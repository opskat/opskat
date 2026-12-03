package assettype

import (
	"context"
	"fmt"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/model/entity/policy"
	"github.com/opskat/opskat/internal/service/credential_resolver"
	"github.com/opskat/opskat/internal/service/credential_svc"
)

type kafkaHandler struct{}

func init() {
	Register(&kafkaHandler{})
	policy.RegisterDefaultPolicy("kafka", func() any { return asset_entity.DefaultKafkaPolicy() })
}

func (h *kafkaHandler) Type() string     { return asset_entity.AssetTypeKafka }
func (h *kafkaHandler) DefaultPort() int { return 9092 }

func (h *kafkaHandler) SafeView(a *asset_entity.Asset) map[string]any {
	cfg, err := a.GetKafkaConfig()
	if err != nil || cfg == nil {
		return nil
	}
	return map[string]any{
		"brokers":        cfg.Brokers,
		"client_id":      cfg.ClientID,
		"sasl_mechanism": cfg.SASLMechanism,
		"username":       cfg.Username,
		"tls":            cfg.TLS,
	}
}

func (h *kafkaHandler) AuthenticationAssociation(a *asset_entity.Asset) (AuthenticationAssociation, bool, error) {
	cfg, err := a.GetKafkaConfig()
	if err != nil || cfg == nil {
		return AuthenticationAssociation{}, false, err
	}
	return passwordAuthenticationAssociation(cfg.CredentialID)
}

func (h *kafkaHandler) ResolvePassword(ctx context.Context, a *asset_entity.Asset) (string, error) {
	cfg, err := a.GetKafkaConfig()
	if err != nil {
		return "", fmt.Errorf("get Kafka config failed: %w", err)
	}
	return credential_resolver.Default().ResolvePasswordGeneric(ctx, cfg)
}

func (h *kafkaHandler) DefaultPolicy() any { return asset_entity.DefaultKafkaPolicy() }
func (h *kafkaHandler) PolicyKind() string { return policy.PolicyKindKafka }

func (h *kafkaHandler) ValidateCreateArgs(args map[string]any) error {
	if len(ArgStringSlice(args, "brokers")) == 0 {
		host := ArgString(args, "host")
		port := ArgInt(args, "port")
		if host == "" || port <= 0 {
			return fmt.Errorf("missing required parameter: brokers (or host+port) for kafka type")
		}
	}
	mechanism := ArgString(args, "sasl_mechanism")
	if mechanism != "" && mechanism != asset_entity.KafkaSASLNone {
		if ArgString(args, "username") == "" {
			return fmt.Errorf("missing required parameter: username for Kafka SASL")
		}
		if ArgString(args, "password") == "" && ArgInt64(args, "credential_id") <= 0 {
			return fmt.Errorf("missing required parameter: password or credential_id for Kafka SASL")
		}
	}
	return nil
}

func (h *kafkaHandler) ApplyCreateArgs(_ context.Context, a *asset_entity.Asset, args map[string]any) error {
	a.SSHTunnelID = ArgInt64(args, "ssh_asset_id")
	cfg := &asset_entity.KafkaConfig{
		Brokers:               ArgStringSlice(args, "brokers"),
		ClientID:              ArgString(args, "client_id"),
		SASLMechanism:         ArgString(args, "sasl_mechanism"),
		Username:              ArgString(args, "username"),
		CredentialID:          ArgInt64(args, "credential_id"),
		TLS:                   ArgBool(args, "tls"),
		TLSInsecure:           ArgBool(args, "tls_insecure"),
		TLSServerName:         ArgString(args, "tls_server_name"),
		RequestTimeoutSeconds: ArgInt(args, "request_timeout_seconds"),
		MessagePreviewBytes:   ArgInt(args, "message_preview_bytes"),
		MessageFetchLimit:     ArgInt(args, "message_fetch_limit"),
		SSHAssetID:            a.SSHTunnelID,
	}
	if err := applyTLSCertArgs(args, kafkaTLSCertStore(cfg)); err != nil {
		return err
	}
	if len(cfg.Brokers) == 0 {
		host := ArgString(args, "host")
		port := ArgInt(args, "port")
		if host != "" && port > 0 {
			cfg.Brokers = []string{fmt.Sprintf("%s:%d", host, port)}
		}
	}
	if cfg.SASLMechanism == "" {
		cfg.SASLMechanism = asset_entity.KafkaSASLNone
	}
	if password := ArgString(args, "password"); password != "" {
		encrypted, err := credential_svc.Default().Encrypt(password)
		if err != nil {
			return fmt.Errorf("encrypt Kafka password: %w", err)
		}
		cfg.Password = encrypted
		cfg.CredentialID = 0
	}
	if err := applyProxyChainArg(a, args, &cfg.ProxyChain, &cfg.SSHAssetID); err != nil {
		return err
	}
	return a.SetKafkaConfig(cfg)
}

func (h *kafkaHandler) ApplyUpdateArgs(_ context.Context, a *asset_entity.Asset, args map[string]any) error {
	cfg, err := a.GetKafkaConfig()
	if err != nil || cfg == nil {
		return err
	}
	if brokers := ArgStringSlice(args, "brokers"); len(brokers) > 0 {
		cfg.Brokers = brokers
	}
	if v := ArgString(args, "client_id"); v != "" {
		cfg.ClientID = v
	}
	if _, ok := args["sasl_mechanism"]; ok {
		cfg.SASLMechanism = ArgString(args, "sasl_mechanism")
	}
	if _, ok := args["username"]; ok {
		cfg.Username = ArgString(args, "username")
	}
	if _, ok := args["credential_id"]; ok {
		cfg.CredentialID = ArgInt64(args, "credential_id")
		cfg.Password = ""
	}
	if _, ok := args["tls"]; ok {
		cfg.TLS = ArgBool(args, "tls")
	}
	if _, ok := args["tls_insecure"]; ok {
		cfg.TLSInsecure = ArgBool(args, "tls_insecure")
	}
	if _, ok := args["tls_server_name"]; ok {
		cfg.TLSServerName = ArgString(args, "tls_server_name")
	}
	if err := applyTLSCertArgs(args, kafkaTLSCertStore(cfg)); err != nil {
		return err
	}
	if _, ok := args["request_timeout_seconds"]; ok {
		cfg.RequestTimeoutSeconds = ArgInt(args, "request_timeout_seconds")
	}
	if _, ok := args["message_preview_bytes"]; ok {
		cfg.MessagePreviewBytes = ArgInt(args, "message_preview_bytes")
	}
	if _, ok := args["message_fetch_limit"]; ok {
		cfg.MessageFetchLimit = ArgInt(args, "message_fetch_limit")
	}
	if _, ok := args["ssh_asset_id"]; ok {
		a.SSHTunnelID = ArgInt64(args, "ssh_asset_id")
		cfg.SSHAssetID = a.SSHTunnelID
	}
	if password := ArgString(args, "password"); password != "" {
		encrypted, err := credential_svc.Default().Encrypt(password)
		if err != nil {
			return fmt.Errorf("encrypt Kafka password: %w", err)
		}
		cfg.Password = encrypted
		cfg.CredentialID = 0
	}
	if err := applyProxyChainArg(a, args, &cfg.ProxyChain, &cfg.SSHAssetID); err != nil {
		return err
	}
	return a.SetKafkaConfig(cfg)
}

func kafkaTLSCertStore(cfg *asset_entity.KafkaConfig) tlsCertStore {
	return tlsCertStore{
		caFile: &cfg.TLSCAFile, certFile: &cfg.TLSCertFile, keyFile: &cfg.TLSKeyFile,
		caPEM: &cfg.TLSCAPEM, certPEM: &cfg.TLSCertPEM, keyPEM: &cfg.TLSKeyPEM,
	}
}

func (h *kafkaHandler) VisitBackupRefs(a *asset_entity.Asset, fn BackupRefVisitor) error {
	if a == nil || a.Config == "" {
		return nil
	}
	cfg, err := a.GetKafkaConfig()
	if err != nil {
		return err
	}
	changed := false
	visitRef(BackupRefCredential, "credential_id", &cfg.CredentialID, fn, &changed)
	visitRef(BackupRefCredential, "schema_registry.credential_id", &cfg.SchemaRegistry.CredentialID, fn, &changed)
	for i := range cfg.Connect.Clusters {
		visitRef(BackupRefCredential, fmt.Sprintf("connect.clusters[%d].credential_id", i), &cfg.Connect.Clusters[i].CredentialID, fn, &changed)
	}
	visitRef(BackupRefAsset, "ssh_asset_id", &cfg.SSHAssetID, fn, &changed)
	visitProxyChainRefs("proxy_chain", &cfg.ProxyChain, fn, &changed)
	if !changed {
		return nil
	}
	return a.SetKafkaConfig(cfg)
}

func (h *kafkaHandler) VisitBackupSecrets(_ context.Context, a *asset_entity.Asset, _ BackupCodecOptions, fn BackupSecretVisitor) error {
	if a == nil || a.Config == "" {
		return nil
	}
	cfg, err := a.GetKafkaConfig()
	if err != nil {
		return err
	}
	changed := false
	if err := visitSecretField(BackupSecret{Field: "password"}, &cfg.Password, fn, &changed); err != nil {
		return err
	}
	if err := visitSecretField(BackupSecret{Field: "tls_key_pem"}, &cfg.TLSKeyPEM, fn, &changed); err != nil {
		return err
	}
	if err := visitSecretField(BackupSecret{Field: "schema_registry.password"}, &cfg.SchemaRegistry.Password, fn, &changed); err != nil {
		return err
	}
	for i := range cfg.Connect.Clusters {
		field := fmt.Sprintf("connect.clusters[%d].password", i)
		if err := visitSecretField(BackupSecret{Field: field}, &cfg.Connect.Clusters[i].Password, fn, &changed); err != nil {
			return err
		}
	}
	if err := visitProxySecrets(cfg.Proxy, fn, &changed); err != nil {
		return err
	}
	if err := visitProxyChainSecrets(cfg.ProxyChain, fn, &changed); err != nil {
		return err
	}
	if !changed {
		return nil
	}
	return a.SetKafkaConfig(cfg)
}
