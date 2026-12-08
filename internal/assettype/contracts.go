package assettype

import (
	"fmt"
	"maps"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/model/entity/credential_entity"
)

func passwordAutomationContract(configFields, approvalFields []string, normalize func(map[string]any) error) AutomationContract {
	return newAutomationContract(configFields, approvalFields, normalize,
		func(args map[string]any) (CredentialPlan, error) {
			return passwordReferencePlan(args, "password")
		},
		func(args map[string]any, binding CredentialBinding) (map[string]any, error) {
			return bindPasswordCredential(args, binding)
		},
	)
}

func normalizeDefaultPort(port int) func(map[string]any) error {
	return func(args map[string]any) error {
		if ArgInt(args, "port") == 0 {
			args["port"] = port
		}
		return nil
	}
}

func (*sshHandler) AutomationContract() AutomationContract {
	return newAutomationContract(
		[]string{"host", "port", "username", "auth_type", "password", "credential_id", "agent_source_id", "agent_key_fingerprint", "ssh_asset_id", "proxy_chain"},
		[]string{"host", "port", "username", "auth_type", "agent_source_id", "agent_key_fingerprint", "ssh_asset_id", "proxy_chain"},
		normalizeSSHAutomation,
		sshCredentialPlan,
		bindSSHCredential,
	)
}

func normalizeSSHAutomation(args map[string]any) error {
	if ArgInt(args, "port") == 0 {
		args["port"] = 22
	}
	if ArgString(args, "auth_type") == "" {
		switch {
		case ArgString(args, "password") != "":
			args["auth_type"] = asset_entity.AuthTypePassword
		}
	}
	return nil
}

func sshCredentialPlan(args map[string]any) (CredentialPlan, error) {
	authType := ArgString(args, "auth_type")
	credentialID, _, err := positiveInt64Arg(args, "credential_id")
	if err != nil {
		return CredentialPlan{}, err
	}
	password := ArgString(args, "password")
	if authType == asset_entity.AuthTypeAgent {
		return noCredentialPlan("password", "credential_id")(args)
	}
	sources := 0
	if credentialID > 0 {
		sources++
	}
	if password != "" {
		sources++
	}
	if sources > 1 {
		return CredentialPlan{}, fmt.Errorf("credential_id and password are mutually exclusive")
	}
	if credentialID > 0 {
		accepted := []string{credential_entity.TypePassword, credential_entity.TypeSSHKey}
		switch authType {
		case asset_entity.AuthTypePassword:
			accepted = []string{credential_entity.TypePassword}
		case asset_entity.AuthTypeKey:
			accepted = []string{credential_entity.TypeSSHKey}
		}
		return CredentialPlan{Kind: CredentialKindReference, ReferenceID: credentialID, AcceptedTypes: accepted}, nil
	}
	if password != "" {
		if authType != "" && authType != asset_entity.AuthTypePassword {
			return CredentialPlan{}, fmt.Errorf("password conflicts with auth_type %q", authType)
		}
		return CredentialPlan{Kind: CredentialKindNone}, nil
	}
	return CredentialPlan{Kind: CredentialKindNone}, nil
}

func bindSSHCredential(args map[string]any, binding CredentialBinding) (map[string]any, error) {
	out := cloneArgs(args)
	out["credential_id"] = binding.ID
	switch binding.Type {
	case credential_entity.TypePassword:
		if authType := ArgString(out, "auth_type"); authType != "" && authType != asset_entity.AuthTypePassword {
			return nil, fmt.Errorf("password credential conflicts with auth_type %q", authType)
		}
		out["auth_type"] = asset_entity.AuthTypePassword
	case credential_entity.TypeSSHKey:
		if authType := ArgString(out, "auth_type"); authType != "" && authType != asset_entity.AuthTypeKey {
			return nil, fmt.Errorf("SSH key credential conflicts with auth_type %q", authType)
		}
		out["auth_type"] = asset_entity.AuthTypeKey
	default:
		return nil, fmt.Errorf("credential type %q is not accepted for SSH", binding.Type)
	}
	return out, nil
}

func (*databaseHandler) AutomationContract() AutomationContract {
	return newAutomationContract(
		// tls_* 是证书字段组：键在契约里固定，按驱动是否声明 FieldTLSCert 在 database.go 里判定。
		// auth_method / krb_* 是 Kerberos 字段组，同样按驱动是否声明 FieldKerberos 判定。
		withFields(withFields([]string{"driver", "host", "port", "username", "password", "credential_id", "database", "read_only", "query_timeout_seconds", "ssh_asset_id", "proxy_chain", "sqlite_source", "path", argDriverOptions}, tlsConfigArgs()...), kerberosConfigArgs()...),
		// driver_options 留在审批字段里（不算 write-only：其中口令类明文由 DriverOptionsHaveSecret
		// 按驱动声明单独判断），但它是复合值，approvalView 会整体省略；审批与审计里的呈现
		// 由 approvalDriverOptions 给出（口令类只列出已设置）。
		withFields(withFields([]string{"driver", "host", "port", "username", "database", "read_only", "query_timeout_seconds", "ssh_asset_id", "proxy_chain", "sqlite_source", "path", argDriverOptions}, tlsApprovalArgs()...), kerberosApprovalArgs()...),
		normalizeDatabaseAutomation,
		databaseCredentialPlan,
		bindDatabaseCredential,
	).withApprovalExtra(approvalDriverOptions)
}

func normalizeDatabaseAutomation(args map[string]any) error {
	drv, err := requestedDriver(args)
	if err != nil {
		return err
	}
	maps.Copy(args, drv.CreateDefaults(driverArgs(args)))
	return nil
}

// 入参不带 driver 只出现在局部更新里，这时口令规则照常适用：带凭据的局部更新会先经
// AutomationUpdateContext 补上资产现有的 driver，到这里已经能判断驱动用不用口令。
func databaseCredentialPlan(args map[string]any) (CredentialPlan, error) {
	if ArgString(args, "driver") != "" {
		drv, err := requestedDriver(args)
		if err != nil {
			return CredentialPlan{}, err
		}
		if !usesPassword(drv) {
			return noCredentialPlan("password", "credential_id")(args)
		}
	}
	return passwordReferencePlan(args, "password")
}

func bindDatabaseCredential(args map[string]any, binding CredentialBinding) (map[string]any, error) {
	if ArgString(args, "driver") != "" {
		drv, err := requestedDriver(args)
		if err != nil {
			return nil, err
		}
		if !usesPassword(drv) {
			return nil, fmt.Errorf("credential_id is not applicable to %s", drv.Descriptor().Name)
		}
	}
	return bindPasswordCredential(args, binding)
}

func (*redisHandler) AutomationContract() AutomationContract {
	contract := passwordAutomationContract(
		withFields([]string{
			"host", "port", "username", "password", "credential_id", "redis_db", "ssh_asset_id", "proxy_chain",
			"mode", "nodes", "master_name", "sentinel_username", "sentinel_password", "node_address_map",
		}, tlsConfigArgs()...),
		withFields([]string{
			"host", "port", "username", "redis_db", "ssh_asset_id", "proxy_chain",
			"mode", "nodes", "master_name", "sentinel_username", "node_address_map",
		}, tlsApprovalArgs()...),
		normalizeRedisAutomation,
	)
	// node_address_map 不含密钥(宣告地址 → 实际地址，都是 host:port)且已在 ApprovalFields
	// 里,允许它以扁平 map[string]string 的形式出现在审批详情里,审批人能看到将写入的地址映射。
	contract.FlatMapFields = []string{"node_address_map"}
	return contract
}

// normalizeRedisAutomation 只在单机模式(缺省)下补默认端口 6379:集群/哨兵不用 host/port，
// 补了会在审批详情与存储的 config 里注入一个假的 port:6379(E27/E33)。
func normalizeRedisAutomation(args map[string]any) error {
	if ArgString(args, "mode") != "" && ArgString(args, "mode") != asset_entity.RedisModeStandalone {
		return nil
	}
	return normalizeDefaultPort(6379)(args)
}

func (*mongodbHandler) AutomationContract() AutomationContract {
	return passwordAutomationContract(
		[]string{"host", "port", "username", "password", "credential_id", "database", "legacy_compat", "ssh_asset_id", "proxy_chain"},
		[]string{"host", "port", "username", "database", "legacy_compat", "ssh_asset_id", "proxy_chain"},
		normalizeDefaultPort(27017),
	)
}

func (*etcdHandler) AutomationContract() AutomationContract {
	return passwordAutomationContract(
		withFields([]string{"endpoints", "username", "password", "credential_id", "ssh_asset_id", "proxy_chain", "dial_timeout_seconds", "command_timeout_seconds"}, tlsConfigArgs()...),
		withFields([]string{"endpoints", "username", "ssh_asset_id", "proxy_chain", "dial_timeout_seconds", "command_timeout_seconds"}, tlsApprovalArgs()...),
		nil,
	)
}

func (*kafkaHandler) AutomationContract() AutomationContract {
	return passwordAutomationContract(
		withFields([]string{"brokers", "host", "port", "client_id", "sasl_mechanism", "username", "password", "credential_id", "request_timeout_seconds", "message_preview_bytes", "message_fetch_limit", "ssh_asset_id", "proxy_chain"}, tlsConfigArgs()...),
		withFields([]string{"brokers", "host", "port", "client_id", "sasl_mechanism", "username", "request_timeout_seconds", "message_preview_bytes", "message_fetch_limit", "ssh_asset_id", "proxy_chain"}, tlsApprovalArgs()...),
		normalizeKafkaAutomation,
	)
}

func normalizeKafkaAutomation(args map[string]any) error {
	if len(ArgStringSlice(args, "brokers")) == 0 && ArgString(args, "host") != "" {
		port := ArgInt(args, "port")
		if port == 0 {
			port = 9092
			args["port"] = port
		}
	}
	if ArgString(args, "sasl_mechanism") == "" {
		args["sasl_mechanism"] = asset_entity.KafkaSASLNone
	}
	return nil
}

func (*rdpHandler) AutomationContract() AutomationContract {
	return passwordAutomationContract(
		[]string{"host", "port", "username", "password", "credential_id", "domain", "width", "height", "clipboard", "ssh_asset_id", "proxy_chain"},
		[]string{"host", "port", "username", "domain", "width", "height", "clipboard", "ssh_asset_id", "proxy_chain"},
		normalizeRDPAutomation,
	)
}

func normalizeRDPAutomation(args map[string]any) error {
	if ArgInt(args, "port") == 0 {
		args["port"] = 3389
	}
	if ArgInt(args, "width") == 0 {
		args["width"] = asset_entity.RDPDefaultWidth
	}
	if ArgInt(args, "height") == 0 {
		args["height"] = asset_entity.RDPDefaultHeight
	}
	if _, ok := args["clipboard"]; !ok {
		args["clipboard"] = true
	}
	return nil
}

func (*vncHandler) AutomationContract() AutomationContract {
	return passwordAutomationContract(
		[]string{"host", "port", "username", "password", "credential_id", "file_ssh_asset_id", "encryption", "proxy_chain"},
		[]string{"host", "port", "username", "file_ssh_asset_id", "encryption", "proxy_chain"},
		normalizeVNCAutomation,
	)
}

func normalizeVNCAutomation(args map[string]any) error {
	if ArgInt(args, "port") == 0 {
		args["port"] = 5900
	}
	if err := validateVNCEncryptionArg(args); err != nil {
		return err
	}
	if ArgString(args, "encryption") == "" {
		args["encryption"] = string(asset_entity.VNCEncryptionServer)
	}
	return nil
}

func (*ossHandler) AutomationContract() AutomationContract {
	return newAutomationContract(
		[]string{"provider", "endpoint", "region", "bucket", "access_key_id", "secret_access_key", "credential_id", "use_path_style", "use_ssl", "connect_timeout"},
		[]string{"provider", "endpoint", "region", "bucket", "access_key_id", "use_path_style", "use_ssl", "connect_timeout"},
		nil,
		func(args map[string]any) (CredentialPlan, error) {
			return passwordReferencePlan(args, "secret_access_key")
		},
		func(args map[string]any, binding CredentialBinding) (map[string]any, error) {
			return bindPasswordCredential(args, binding)
		},
	)
}

func (*k8sHandler) AutomationContract() AutomationContract {
	return newAutomationContract(
		[]string{"kubeconfig", "namespace", "context", "ssh_asset_id", "proxy_chain", "password", "credential_id"},
		[]string{"namespace", "context", "ssh_asset_id", "proxy_chain"},
		nil, noCredentialPlan("password", "credential_id"), nil,
	)
}

func (*serialHandler) AutomationContract() AutomationContract {
	return newAutomationContract(
		[]string{"port_path", "baud_rate", "data_bits", "stop_bits", "parity", "flow_control", "password", "credential_id"},
		[]string{"port_path", "baud_rate", "data_bits", "stop_bits", "parity", "flow_control"},
		normalizeSerialAutomation, noCredentialPlan("password", "credential_id"), nil,
	)
}

func normalizeSerialAutomation(args map[string]any) error {
	if ArgInt(args, "data_bits") == 0 {
		args["data_bits"] = 8
	}
	if ArgString(args, "stop_bits") == "" {
		args["stop_bits"] = "1"
	}
	if ArgString(args, "parity") == "" {
		args["parity"] = "none"
	}
	return nil
}

func (*localHandler) AutomationContract() AutomationContract {
	return newAutomationContract(
		[]string{"shell", "args", "cwd", "password", "credential_id"},
		[]string{"shell", "args", "cwd"},
		nil, noCredentialPlan("password", "credential_id"), nil,
	)
}
