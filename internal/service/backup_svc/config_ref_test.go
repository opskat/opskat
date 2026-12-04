package backup_svc

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/opskat/opskat/internal/assettype"
	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/model/entity/custom_type_entity"
	"github.com/opskat/opskat/internal/repository/asset_repo"
	"github.com/opskat/opskat/internal/repository/custom_type_repo"
	"github.com/opskat/opskat/internal/repository/ssh_agent_source_repo"
	"github.com/opskat/opskat/pkg/extension"
)

const refTestExtType = "backup-ref-ext"

func registerRefTestExt(t *testing.T) {
	t.Helper()
	require.NoError(t, assettype.RegisterExtensionType(assettype.ExtensionTypeSpec{
		Type:          refTestExtType,
		ExtensionName: "acme",
		ConfigFields:  []string{"endpoint"},
		Connection:    assettype.ExtensionConnectionSpec{ConfigKey: extension.HostConnectionConfigKey, ProxyChain: true, TLS: true},
	}))
	t.Cleanup(func() { assettype.Unregister(refTestExtType) })
}

func sshHopAsset(name string) *asset_entity.Asset {
	return &asset_entity.Asset{
		Name:       name,
		Type:       asset_entity.AssetTypeSSH,
		Status:     asset_entity.StatusActive,
		Config:     `{"host":"10.0.0.1","port":22,"username":"u","auth_type":"password"}`,
		Createtime: 1,
	}
}

func sshLayerChain(ids ...int64) string {
	layers := make([]string, 0, len(ids))
	for i, id := range ids {
		layers = append(layers, fmt.Sprintf(`{"id":"legacy-ssh-%d","type":"ssh","order":%d,"ssh_asset_id":%d}`, id, i+1, id))
	}
	return `{"layers":[` + strings.Join(layers, ",") + `]}`
}

// extConn 解析扩展资产宿主连接配置；键不存在时返回 nil。
func extConn(t *testing.T, a *asset_entity.Asset) *asset_entity.ExtensionConnectionConfig {
	t.Helper()
	var cfg map[string]json.RawMessage
	require.NoError(t, json.Unmarshal([]byte(a.Config), &cfg))
	raw, ok := cfg[extension.HostConnectionConfigKey]
	if !ok {
		return nil
	}
	var conn asset_entity.ExtensionConnectionConfig
	require.NoError(t, json.Unmarshal(raw, &conn))
	return &conn
}

// 部分导出沿资产配置里的每一种 SSH 资产引用补全依赖：SSH 跳板机字段、数据库的 ssh_asset_id、
// VNC 的文件传输 SSH 资产、通用资产的代理链、扩展资产（无论扩展是否加载）宿主连接里的代理链。
func TestExportResolvesDependentAssetsThroughConfigRefs(t *testing.T) {
	ctx := setupBackupTest(t)
	registerRefTestExt(t)
	require.NoError(t, custom_type_repo.CustomType().Create(ctx, grafanaCustomType("grafana")))

	hops := make(map[string]*asset_entity.Asset)
	for _, name := range []string{"hop-jump", "hop-db", "hop-vnc", "hop-gen", "hop-ext", "hop-ext-loaded", "unused"} {
		a := sshHopAsset(name)
		require.NoError(t, asset_repo.Asset().Create(ctx, a))
		hops[name] = a
	}

	selected := []*asset_entity.Asset{
		{Name: "jumper", Type: asset_entity.AssetTypeSSH,
			Config: fmt.Sprintf(`{"host":"10.0.0.2","port":22,"username":"u","auth_type":"password","jump_host_id":%d}`, hops["hop-jump"].ID)},
		{Name: "pg", Type: asset_entity.AssetTypeDatabase,
			Config: fmt.Sprintf(`{"driver":"postgresql","host":"127.0.0.1","port":5432,"username":"u","ssh_asset_id":%d}`, hops["hop-db"].ID)},
		{Name: "vnc", Type: asset_entity.AssetTypeVNC,
			Config: fmt.Sprintf(`{"host":"127.0.0.1","port":5900,"file_ssh_asset_id":%d}`, hops["hop-vnc"].ID)},
		{Name: "gen", Type: asset_entity.AssetTypeGeneric,
			Config: fmt.Sprintf(`{"custom_type":"grafana","values":{"host":{"value":"g"}},"proxy_chain":%s}`, sshLayerChain(hops["hop-gen"].ID))},
		{Name: "ext-unloaded", Type: unloadedExtType, ExtensionName: "acme",
			Config: fmt.Sprintf(`{"endpoint":"https://e",%q:{"proxyChain":%s}}`, extension.HostConnectionConfigKey, sshLayerChain(hops["hop-ext"].ID))},
		{Name: "ext-loaded", Type: refTestExtType, ExtensionName: "acme",
			Config: fmt.Sprintf(`{"endpoint":"https://e",%q:{"proxyChain":%s}}`, extension.HostConnectionConfigKey, sshLayerChain(hops["hop-ext-loaded"].ID))},
	}
	ids := make([]int64, 0, len(selected))
	for _, a := range selected {
		a.Status = asset_entity.StatusActive
		a.Createtime = 1
		require.NoError(t, asset_repo.Asset().Create(ctx, a))
		ids = append(ids, a.ID)
	}

	data, err := Export(ctx, &ExportOptions{AssetIDs: ids}, taggedCredentialCrypto{tag: "loc:"})
	require.NoError(t, err)

	names := make([]string, 0, len(data.Assets))
	for _, a := range data.Assets {
		names = append(names, a.Name)
	}
	assert.ElementsMatch(t, []string{
		"jumper", "pg", "vnc", "gen", "ext-unloaded", "ext-loaded",
		"hop-jump", "hop-db", "hop-vnc", "hop-gen", "hop-ext", "hop-ext-loaded",
	}, names)
}

// 部分导出只带被选中资产引用的 Agent 转发来源；导入时 Agent 转发来源与 Agent 认证来源一样重映射。
func TestBackup_AgentForwardSourceRefs(t *testing.T) {
	src := setupBackupTest(t)
	createAgentSource(t, src, "unused", "unix_socket", "/tmp/unused.sock")
	fwd := createAgentSource(t, src, "fwd", "unix_socket", "/tmp/fwd.sock")
	box := &asset_entity.Asset{
		Name: "fwd-box", Type: asset_entity.AssetTypeSSH, Status: asset_entity.StatusActive, Createtime: 1,
		Config: fmt.Sprintf(`{"host":"h","port":22,"username":"u","auth_type":"password","agent_forwarding":true,"agent_forward_source_id":%d}`, fwd),
	}
	require.NoError(t, asset_repo.Asset().Create(src, box))

	data, err := Export(src, &ExportOptions{AssetIDs: []int64{box.ID}}, nil)
	require.NoError(t, err)
	require.Len(t, data.AgentSources, 1)
	assert.Equal(t, fwd, data.AgentSources[0].ID)

	dst := setupBackupTest(t)
	createAgentSource(t, dst, "pre-1", "unix_socket", "/tmp/pre1.sock")
	createAgentSource(t, dst, "pre-2", "unix_socket", "/tmp/pre2.sock")
	_, err = Import(dst, roundTrip(t, data), &ImportOptions{ImportAssets: true, Mode: "merge"}, nil)
	require.NoError(t, err)

	cfg := findAgentAssetConfig(t, dst, "fwd-box")
	assert.True(t, cfg.AgentForwarding)
	assert.NotEqual(t, fwd, cfg.AgentForwardSourceID)
	var imported int64
	sources, err := ssh_agent_source_repo.SSHAgentSource().List(dst)
	require.NoError(t, err)
	for _, s := range sources {
		if s.Name == "fwd" {
			imported = s.ID
		}
	}
	assert.Equal(t, imported, cfg.AgentForwardSourceID)
}

// 导入回填通用资产代理链与扩展资产（加载与未加载）宿主连接代理链里的 SSH 资产引用：
// 映射到的改成新 ID（legacy-ssh-<id> 层 ID 一起改），映射不到的 SSH 层整层移除，
// 代理链空了就删掉，宿主连接配置空了也整个删掉。
func TestImportRemapsGenericAndExtensionHostChains(t *testing.T) {
	registerRefTestExt(t)
	const hopID, orphanID = 5, 99
	connKey := extension.HostConnectionConfigKey
	ct := grafanaCustomType("grafana")
	ct.ID = 1
	data := &BackupData{
		Version:     BackupFormatVersion,
		CustomTypes: []*custom_type_entity.CustomType{ct},
		Assets: []*asset_entity.Asset{
			{ID: hopID, Name: "hop", Type: asset_entity.AssetTypeSSH, Status: asset_entity.StatusActive, Createtime: 1,
				Config: `{"host":"10.0.0.1","port":22,"username":"u","auth_type":"password"}`},
			{ID: 6, Name: "gen", Type: asset_entity.AssetTypeGeneric, Status: asset_entity.StatusActive, Createtime: 1,
				Config: fmt.Sprintf(`{"custom_type":"grafana","values":{"host":{"value":"g"}},"proxy_chain":%s}`, sshLayerChain(hopID))},
			{ID: 7, Name: "ext-mapped", Type: unloadedExtType, ExtensionName: "acme", Status: asset_entity.StatusActive, Createtime: 1,
				Config: fmt.Sprintf(`{%q:{"proxyChain":%s}}`, connKey, sshLayerChain(hopID))},
			{ID: 8, Name: "ext-orphan", Type: unloadedExtType, ExtensionName: "acme", Status: asset_entity.StatusActive, Createtime: 1,
				Config: fmt.Sprintf(`{%q:{"proxyChain":%s}}`, connKey, sshLayerChain(orphanID))},
			{ID: 9, Name: "ext-orphan-tls", Type: unloadedExtType, ExtensionName: "acme", Status: asset_entity.StatusActive, Createtime: 1,
				Config: fmt.Sprintf(`{%q:{"tls":{"enabled":true},"proxyChain":{"layers":[{"id":"legacy-ssh-%d","type":"ssh","order":1,"ssh_asset_id":%d},{"id":"s","type":"socks5","order":2,"host":"127.0.0.1","port":1080}]}}}`,
					connKey, orphanID, orphanID)},
			{ID: 10, Name: "ext-loaded", Type: refTestExtType, ExtensionName: "acme", Status: asset_entity.StatusActive, Createtime: 1,
				Config: fmt.Sprintf(`{"endpoint":"https://e",%q:{"proxyChain":%s}}`, connKey, sshLayerChain(hopID, orphanID))},
		},
	}

	ctx := setupBackupTest(t)
	seedDummyAssets(t, ctx, 20)
	_, err := Import(ctx, data, &ImportOptions{ImportAssets: true, Mode: "merge"}, taggedCredentialCrypto{tag: "dst:"})
	require.NoError(t, err)

	newHop := findAssetByName(t, ctx, "hop")
	require.NotEqual(t, int64(hopID), newHop.ID)
	wantLayer := func(t *testing.T, chain *asset_entity.ProxyChainConfig) {
		t.Helper()
		require.NotNil(t, chain)
		require.Len(t, chain.Layers, 1)
		assert.Equal(t, newHop.ID, chain.Layers[0].SSHAssetID)
		assert.Equal(t, asset_entity.LegacySSHProxyLayerID(newHop.ID), chain.Layers[0].ID)
	}

	genCfg, err := findAssetByName(t, ctx, "gen").GetGenericConfig()
	require.NoError(t, err)
	wantLayer(t, genCfg.ProxyChain)

	mapped := extConn(t, findAssetByName(t, ctx, "ext-mapped"))
	require.NotNil(t, mapped)
	wantLayer(t, mapped.ProxyChain)

	assert.Nil(t, extConn(t, findAssetByName(t, ctx, "ext-orphan")), "a connection config left empty is removed")

	orphanTLS := extConn(t, findAssetByName(t, ctx, "ext-orphan-tls"))
	require.NotNil(t, orphanTLS)
	require.NotNil(t, orphanTLS.TLS)
	assert.True(t, orphanTLS.TLS.Enabled)
	require.NotNil(t, orphanTLS.ProxyChain)
	require.Len(t, orphanTLS.ProxyChain.Layers, 1)
	assert.Equal(t, asset_entity.ProxyChainLayerSOCKS5, orphanTLS.ProxyChain.Layers[0].Type)

	loaded := findAssetByName(t, ctx, "ext-loaded")
	loadedConn := extConn(t, loaded)
	require.NotNil(t, loadedConn)
	wantLayer(t, loadedConn.ProxyChain)
	var loadedCfg map[string]any
	require.NoError(t, json.Unmarshal([]byte(loaded.Config), &loadedCfg))
	assert.Equal(t, "https://e", loadedCfg["endpoint"])
}

// Agent 转发引用的来源不在备份里时，与 Agent 认证一样在写入前整体拒绝。
func TestImport_AgentForwardSourceMissingIsRejected(t *testing.T) {
	ctx := setupBackupTest(t)
	asset := &asset_entity.Asset{Name: "fwd-orphan", Type: asset_entity.AssetTypeSSH, Status: asset_entity.StatusActive,
		Config: `{"host":"h","port":22,"username":"u","auth_type":"password","agent_forwarding":true,"agent_forward_source_id":99}`}
	_, err := Import(ctx, &BackupData{Version: BackupFormatVersion, Assets: []*asset_entity.Asset{asset}},
		&ImportOptions{ImportAssets: true, Mode: "merge"}, nil)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "fwd-orphan")
	assert.Contains(t, err.Error(), "99")
	assets, err := asset_repo.Asset().List(ctx, asset_repo.ListOptions{})
	require.NoError(t, err)
	assert.Empty(t, assets)
}
