package backup_svc

import (
	"encoding/json"
	"testing"

	. "github.com/smartystreets/goconvey/convey"
)

func TestEncryptDecryptBackup(t *testing.T) {
	Convey("加密解密备份", t, func() {
		plainData := []byte(`{"version":1,"assets":[{"id":1,"name":"test"}]}`)
		password := "my-secret-password"

		Convey("正常加密解密往返", func() {
			encrypted, err := EncryptBackup(plainData, password)
			So(err, ShouldBeNil)
			So(encrypted, ShouldNotBeEmpty)

			decrypted, err := DecryptBackup(encrypted, password)
			So(err, ShouldBeNil)
			So(decrypted, ShouldResemble, plainData)
		})

		Convey("使用错误密码解密失败", func() {
			encrypted, err := EncryptBackup(plainData, password)
			So(err, ShouldBeNil)

			_, err = DecryptBackup(encrypted, "wrong-password")
			So(err, ShouldNotBeNil)
			So(err.Error(), ShouldContainSubstring, "解密失败")
		})

		Convey("空数据加密解密往返", func() {
			emptyData := []byte(`{}`)
			encrypted, err := EncryptBackup(emptyData, password)
			So(err, ShouldBeNil)
			So(encrypted, ShouldNotBeEmpty)

			decrypted, err := DecryptBackup(encrypted, password)
			So(err, ShouldBeNil)
			So(decrypted, ShouldResemble, emptyData)
		})
	})
}

func TestIsEncryptedBackup(t *testing.T) {
	Convey("检测是否为加密备份", t, func() {
		Convey("加密数据返回 true", func() {
			plainData := []byte(`{"test":"data"}`)
			encrypted, err := EncryptBackup(plainData, "password")
			So(err, ShouldBeNil)
			So(IsEncryptedBackup(encrypted), ShouldBeTrue)
		})

		Convey("普通 JSON 返回 false", func() {
			So(IsEncryptedBackup([]byte(`{"format":"other","version":1}`)), ShouldBeFalse)
		})

		Convey("无效 JSON 返回 false", func() {
			So(IsEncryptedBackup([]byte(`not json`)), ShouldBeFalse)
		})

		Convey("空数据返回 false", func() {
			So(IsEncryptedBackup([]byte{}), ShouldBeFalse)
		})
	})
}

func TestDecryptBackupErrors(t *testing.T) {
	Convey("解密错误处理", t, func() {
		Convey("无效信封 JSON 返回错误", func() {
			_, err := DecryptBackup([]byte(`not valid json`), "password")
			So(err, ShouldNotBeNil)
		})

		Convey("不支持的版本返回错误", func() {
			envelope := EncryptedBackup{
				Format:  "opskat-encrypted-backup",
				Version: 99,
				KDF: KDFParams{
					Algorithm: "argon2id",
					Time:      3,
					Memory:    64 * 1024,
					Threads:   4,
					Salt:      "AAAAAAAAAAAAAAAAAAAAAA==",
				},
				Encryption: EncryptionParams{
					Algorithm: "aes-256-gcm",
					Nonce:     "AAAAAAAAAAAAAAAA",
				},
				Ciphertext: "AAAA",
			}
			data, err := json.Marshal(envelope)
			So(err, ShouldBeNil)

			_, err = DecryptBackup(data, "password")
			So(err, ShouldNotBeNil)
			So(err.Error(), ShouldContainSubstring, "不支持的加密版本")
		})
	})
}

func TestCryptoHardeningAndEnvelopeV2(t *testing.T) {
	Convey("加密备份安全加固与 Version 2 AAD 信封", t, func() {
		plain := []byte(`{"version":"1.0","assets":[{"name":"box"}]}`)

		Convey("EncryptBackup 拒绝空密码", func() {
			_, err := EncryptBackup(plain, "")
			So(err, ShouldNotBeNil)
		})

		Convey("EncryptBackup 生成 Version 2 信封，篡改任意信封元数据均拒绝解密", func() {
			enc, err := EncryptBackup(plain, "strong-pass")
			So(err, ShouldBeNil)

			var env EncryptedBackup
			So(json.Unmarshal(enc, &env), ShouldBeNil)
			So(env.Version, ShouldEqual, 2)

			// 正常解密
			dec, err := DecryptBackup(enc, "strong-pass")
			So(err, ShouldBeNil)
			So(dec, ShouldResemble, plain)

			// 篡改 Version（如降级到 1）或 KDF/Encryption 元数据
			tamperCases := []struct {
				name   string
				mutate func(*EncryptedBackup)
			}{
				{"format", func(e *EncryptedBackup) { e.Format = "other-format" }},
				{"downgrade version to 1", func(e *EncryptedBackup) { e.Version = 1 }},
				{"kdf algorithm", func(e *EncryptedBackup) { e.KDF.Algorithm = "pbkdf2" }},
				{"encryption algorithm", func(e *EncryptedBackup) { e.Encryption.Algorithm = "aes-128-gcm" }},
			}
			for _, tc := range tamperCases {
				tampered := env
				tc.mutate(&tampered)
				raw, mErr := json.Marshal(tampered)
				So(mErr, ShouldBeNil)
				_, dErr := DecryptBackup(raw, "strong-pass")
				So(dErr, ShouldNotBeNil)
			}
		})

		Convey("DecryptBackup 完整兼容既有 Version 1（无 AAD）加密备份", func() {
			// 手工构造一个合规的 Version 1（无 AAD）信封
			v1, err := encryptBackupV1ForTest(plain, "legacy-pass")
			So(err, ShouldBeNil)
			dec, err := DecryptBackup(v1, "legacy-pass")
			So(err, ShouldBeNil)
			So(dec, ShouldResemble, plain)
		})

		Convey("DecryptBackup 拒绝畸形参数与越界 KDF/Nonce（不 Panic、不 OOM）", func() {
			validEnc, err := EncryptBackup(plain, "strong-pass")
			So(err, ShouldBeNil)
			var base EncryptedBackup
			So(json.Unmarshal(validEnc, &base), ShouldBeNil)

			invalidCases := []struct {
				name   string
				mutate func(*EncryptedBackup)
			}{
				{"time=0", func(e *EncryptedBackup) { e.KDF.Time = 0 }},
				{"time=17", func(e *EncryptedBackup) { e.KDF.Time = 17 }},
				{"memory too small", func(e *EncryptedBackup) { e.KDF.Memory = 4 * 1024 }},
				{"memory OOM", func(e *EncryptedBackup) { e.KDF.Memory = 1024 * 1024 }},
				{"threads=0", func(e *EncryptedBackup) { e.KDF.Threads = 0 }},
				{"threads=17", func(e *EncryptedBackup) { e.KDF.Threads = 17 }},
				{"nonce wrong length", func(e *EncryptedBackup) { e.Encryption.Nonce = "AAAA" }},
				{"unknown kdf", func(e *EncryptedBackup) { e.KDF.Algorithm = "scrypt" }},
				{"unknown cipher", func(e *EncryptedBackup) { e.Encryption.Algorithm = "chacha20" }},
			}
			for _, tc := range invalidCases {
				bad := base
				tc.mutate(&bad)
				raw, mErr := json.Marshal(bad)
				So(mErr, ShouldBeNil)
				So(func() {
					_, dErr := DecryptBackup(raw, "strong-pass")
					So(dErr, ShouldNotBeNil)
				}, ShouldNotPanic)
			}
		})
	})
}
