package backup_svc

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"

	"golang.org/x/crypto/argon2"
)

// Argon2id 参数与校验边界
const (
	argon2Time    = 3
	argon2Memory  = 64 * 1024 // 64 MiB (KiB)
	argon2Threads = 4
	argon2KeyLen  = 32 // AES-256
	saltLen       = 16

	encryptedBackupFormat    = "opskat-encrypted-backup"
	encryptedBackupVersionV1 = 1
	// encryptedBackupVersionV2 把信封元数据作为 AAD 绑定进认证标签。除此之外，它也是让只认
	// 信封 v1 的旧版 OpsKat 拒绝这些备份的开关：旧版无法安全导入内容格式 2.0（会把明文密钥
	// 原样落库），所以不要为了兼容旧版把加密时写出的信封版本降回 v1。
	encryptedBackupVersionV2 = 2
	kdfAlgorithmArgon2id     = "argon2id"
	encAlgorithmAES256GCM    = "aes-256-gcm"

	minArgon2Time    = 1
	maxArgon2Time    = 16
	minArgon2Memory  = 8 * 1024   // 8 MiB (KiB)
	maxArgon2Memory  = 512 * 1024 // 512 MiB (KiB)
	minArgon2Threads = 1
	maxArgon2Threads = 16
	minSaltLen       = 8
	maxSaltLen       = 64
	gcmNonceLen      = 12
)

// EncryptedBackup 加密备份信封
type EncryptedBackup struct {
	Format     string           `json:"format"`
	Version    int              `json:"version"`
	KDF        KDFParams        `json:"kdf"`
	Encryption EncryptionParams `json:"encryption"`
	Ciphertext string           `json:"ciphertext"`
}

// KDFParams 密钥派生参数
type KDFParams struct {
	Algorithm string `json:"algorithm"`
	Time      uint32 `json:"time"`
	Memory    uint32 `json:"memory"`
	Threads   uint8  `json:"threads"`
	Salt      string `json:"salt"`
}

// EncryptionParams 加密参数
type EncryptionParams struct {
	Algorithm string `json:"algorithm"`
	Nonce     string `json:"nonce"`
}

// envelopeAAD builds deterministic Additional Authenticated Data binding the Version 2
// envelope metadata (format|version|kdf|encryption) into the AES-256-GCM authentication tag.
func envelopeAAD(env EncryptedBackup) []byte {
	return []byte(fmt.Sprintf(
		"%s|%d|%s|%d|%d|%d|%s|%s|%s",
		env.Format,
		env.Version,
		env.KDF.Algorithm,
		env.KDF.Time,
		env.KDF.Memory,
		env.KDF.Threads,
		env.KDF.Salt,
		env.Encryption.Algorithm,
		env.Encryption.Nonce,
	))
}

// EncryptBackup 使用密码加密备份数据（Version 2 信封，绑定元数据 AAD）
func EncryptBackup(plainJSON []byte, password string) ([]byte, error) {
	if password == "" {
		return nil, fmt.Errorf("备份密码不能为空")
	}

	// 生成随机 salt
	salt := make([]byte, saltLen)
	if _, err := rand.Read(salt); err != nil {
		return nil, fmt.Errorf("生成 salt 失败: %w", err)
	}

	// Argon2id 派生密钥
	key := argon2.IDKey([]byte(password), salt, argon2Time, argon2Memory, argon2Threads, argon2KeyLen)
	defer func() {
		for i := range key {
			key[i] = 0
		}
	}()

	// AES-256-GCM 加密
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("创建 AES cipher 失败: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("创建 GCM 失败: %w", err)
	}

	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, fmt.Errorf("生成 nonce 失败: %w", err)
	}

	// 构建 Version 2 信封元数据并绑定为 AAD
	envelope := EncryptedBackup{
		Format:  encryptedBackupFormat,
		Version: encryptedBackupVersionV2,
		KDF: KDFParams{
			Algorithm: kdfAlgorithmArgon2id,
			Time:      argon2Time,
			Memory:    argon2Memory,
			Threads:   argon2Threads,
			Salt:      base64.StdEncoding.EncodeToString(salt),
		},
		Encryption: EncryptionParams{
			Algorithm: encAlgorithmAES256GCM,
			Nonce:     base64.StdEncoding.EncodeToString(nonce),
		},
	}

	ciphertext := gcm.Seal(nil, nonce, plainJSON, envelopeAAD(envelope))
	envelope.Ciphertext = base64.StdEncoding.EncodeToString(ciphertext)

	return json.MarshalIndent(envelope, "", "  ")
}

// DecryptBackup 使用密码解密备份数据（兼容 Version 1 无 AAD 与 Version 2 AAD 绑定信封）
func DecryptBackup(envelopeJSON []byte, password string) ([]byte, error) {
	var envelope EncryptedBackup
	if err := json.Unmarshal(envelopeJSON, &envelope); err != nil {
		return nil, fmt.Errorf("解析加密信封失败: %w", err)
	}

	if envelope.Format != encryptedBackupFormat {
		return nil, fmt.Errorf("不支持的备份格式: %q", envelope.Format)
	}
	if envelope.Version != encryptedBackupVersionV1 && envelope.Version != encryptedBackupVersionV2 {
		return nil, fmt.Errorf("不支持的加密版本: %d", envelope.Version)
	}
	if envelope.KDF.Algorithm != kdfAlgorithmArgon2id {
		return nil, fmt.Errorf("不支持的 KDF 算法: %q", envelope.KDF.Algorithm)
	}
	if envelope.Encryption.Algorithm != encAlgorithmAES256GCM {
		return nil, fmt.Errorf("不支持的加密算法: %q", envelope.Encryption.Algorithm)
	}
	if envelope.KDF.Time < minArgon2Time || envelope.KDF.Time > maxArgon2Time {
		return nil, fmt.Errorf("无效的 KDF 迭代次数: %d", envelope.KDF.Time)
	}
	if envelope.KDF.Memory < minArgon2Memory || envelope.KDF.Memory > maxArgon2Memory {
		return nil, fmt.Errorf("无效的 KDF 内存参数: %d", envelope.KDF.Memory)
	}
	if envelope.KDF.Threads < minArgon2Threads || envelope.KDF.Threads > maxArgon2Threads {
		return nil, fmt.Errorf("无效的 KDF 并行度: %d", envelope.KDF.Threads)
	}

	salt, err := base64.StdEncoding.DecodeString(envelope.KDF.Salt)
	if err != nil {
		return nil, fmt.Errorf("解码 salt 失败: %w", err)
	}
	if len(salt) < minSaltLen || len(salt) > maxSaltLen {
		return nil, fmt.Errorf("无效的 salt 长度: %d", len(salt))
	}
	nonce, err := base64.StdEncoding.DecodeString(envelope.Encryption.Nonce)
	if err != nil {
		return nil, fmt.Errorf("解码 nonce 失败: %w", err)
	}
	if len(nonce) != gcmNonceLen {
		return nil, fmt.Errorf("无效的 nonce 长度: %d", len(nonce))
	}
	ciphertext, err := base64.StdEncoding.DecodeString(envelope.Ciphertext)
	if err != nil {
		return nil, fmt.Errorf("解码密文失败: %w", err)
	}

	// 使用校验后的 KDF 参数派生密钥
	key := argon2.IDKey([]byte(password), salt, envelope.KDF.Time, envelope.KDF.Memory, envelope.KDF.Threads, argon2KeyLen)
	defer func() {
		for i := range key {
			key[i] = 0
		}
	}()

	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("创建 AES cipher 失败: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("创建 GCM 失败: %w", err)
	}
	if len(nonce) != gcm.NonceSize() {
		return nil, fmt.Errorf("无效的 nonce 长度: %d", len(nonce))
	}
	if len(ciphertext) < gcm.Overhead() {
		return nil, fmt.Errorf("解密失败，密码错误或数据损坏")
	}

	var aad []byte
	if envelope.Version == encryptedBackupVersionV2 {
		aad = envelopeAAD(envelope)
	}
	plaintext, err := gcm.Open(nil, nonce, ciphertext, aad)
	if err != nil {
		return nil, fmt.Errorf("解密失败，密码错误或数据损坏")
	}

	return plaintext, nil
}

// IsEncryptedBackup 检测数据是否为加密备份
func IsEncryptedBackup(data []byte) bool {
	var probe struct {
		Format string `json:"format"`
	}
	if err := json.Unmarshal(data, &probe); err != nil {
		return false
	}
	return probe.Format == encryptedBackupFormat
}
