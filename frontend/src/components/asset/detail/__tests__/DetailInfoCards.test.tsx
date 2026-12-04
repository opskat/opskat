import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import type { ComponentType } from "react";
import { render, cleanup, within, screen } from "@testing-library/react";
import { asset_entity, system } from "../../../../../wailsjs/go/models";
import { ListDatabaseDrivers } from "../../../../../wailsjs/go/query/Query";
import { refreshDatabaseDrivers } from "@/lib/dbDrivers";
import type { DetailInfoCardProps } from "@/lib/assetTypes/types";
import { BUILTIN_DRIVERS, EXT_DRIVER } from "@/__tests__/dbDriverFixtures";
import { SSHDetailInfoCard } from "../SSHDetailInfoCard";
import { DatabaseDetailInfoCard } from "../DatabaseDetailInfoCard";
import { RedisDetailInfoCard } from "../RedisDetailInfoCard";
import { MongoDBDetailInfoCard } from "../MongoDBDetailInfoCard";
import { K8sDetailInfoCard } from "../K8sDetailInfoCard";
import { SerialDetailInfoCard } from "../SerialDetailInfoCard";
import { EtcdDetailInfoCard } from "../EtcdDetailInfoCard";
import { KafkaDetailInfoCard } from "../KafkaDetailInfoCard";
import { OSSDetailInfoCard } from "../OSSDetailInfoCard";
import { VNCDetailInfoCard } from "../VNCDetailInfoCard";

afterEach(() => {
  cleanup();
});

// SSHDetailInfoCard 的 Agent 详情读取绑定;仅 agent 认证调用。
let agentDetail: Partial<system.AgentAssetDetail> | null = null;
let agentDetailError: string | null = null;

vi.mock("../../../../../wailsjs/go/system/System", () => ({
  GetAgentAssetDetail: (id: number, fp: string) =>
    agentDetailError
      ? Promise.reject(new Error(agentDetailError))
      : Promise.resolve({
          source_id: id,
          source_name: "System Agent",
          fingerprint: fp,
          availability: "ok",
          type: "ssh-ed25519",
          comment: "work key",
          ...agentDetail,
        }),
  GetAgentSource: vi.fn(() => {
    throw new Error("GetAgentSource 不应被资产详情调用(会暴露端点)");
  }),
}));

beforeEach(() => {
  agentDetail = null;
  agentDetailError = null;
});

function makeAsset(type: string, config: Record<string, unknown>): asset_entity.Asset {
  return new asset_entity.Asset({
    ID: 1,
    Name: "test-asset",
    Type: type,
    Config: JSON.stringify(config),
    CmdPolicy: "",
    GroupID: 0,
    Icon: "",
    Tags: "",
    Description: "",
    SortOrder: 0,
    sshTunnelId: 0,
    Status: 1,
    Createtime: 0,
    Updatetime: 0,
  });
}

function makeAssetWithTunnel(type: string, config: Record<string, unknown>, sshTunnelId: number): asset_entity.Asset {
  const asset = makeAsset(type, config);
  asset.sshTunnelId = sshTunnelId;
  return asset;
}

const noopTunnel = vi.fn(() => null);

describe("SSHDetailInfoCard", () => {
  it("renders SSH connection fields", () => {
    const asset = makeAsset("ssh", {
      host: "10.0.0.1",
      port: 22,
      username: "root",
      auth_type: "password",
      password: "secret",
    });
    const { getByText } = render(<SSHDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);
    expect(getByText("10.0.0.1")).toBeInTheDocument();
    expect(getByText("22")).toBeInTheDocument();
    expect(getByText("root")).toBeInTheDocument();
  });

  it("renders jump host when present", () => {
    const tunnelFn = vi.fn((id?: number) => (id === 5 ? "jump-server" : null));
    const asset = makeAsset("ssh", {
      host: "10.0.0.1",
      port: 22,
      username: "root",
      auth_type: "key",
      jump_host_id: 5,
    });
    const { getByText } = render(<SSHDetailInfoCard asset={asset} sshTunnelName={tunnelFn} />);
    expect(getByText("jump-server")).toBeInTheDocument();
  });

  it("renders jump host from asset field when saved config omits jump_host_id", () => {
    const tunnelFn = vi.fn((id?: number) => (id === 7 ? "asset-level-jump" : null));
    const asset = makeAssetWithTunnel(
      "ssh",
      {
        host: "10.0.0.1",
        port: 22,
        username: "root",
        auth_type: "password",
      },
      7
    );
    const { getByText } = render(<SSHDetailInfoCard asset={asset} sshTunnelName={tunnelFn} />);
    expect(getByText("asset-level-jump")).toBeInTheDocument();
  });

  it("renders proxy section when present", () => {
    const asset = makeAsset("ssh", {
      host: "10.0.0.1",
      port: 22,
      username: "root",
      auth_type: "password",
      proxy: { type: "socks5", host: "proxy.example.com", port: 1080, username: "proxyuser" },
    });
    const { getByText } = render(<SSHDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);
    expect(getByText("SOCKS5")).toBeInTheDocument();
    expect(getByText("proxy.example.com:1080")).toBeInTheDocument();
    expect(getByText("proxyuser")).toBeInTheDocument();
  });
});

describe("SSHDetailInfoCard Agent 认证", () => {
  const AGENT_FP = "SHA256:AGENTDETAILFINGERPRINTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const agentAsset = () =>
    makeAsset("ssh", {
      host: "10.0.0.1",
      port: 22,
      username: "root",
      auth_type: "agent",
      agent_source_id: 3,
      agent_key_fingerprint: AGENT_FP,
    });

  it("可用:显示 认证类型/来源名/已存指纹/当前可用性/密钥类型/备注;不调用 GetAgentSource(不暴露端点)", async () => {
    agentDetail = { availability: "ok", type: "ssh-ed25519", comment: "dev key" };
    render(<SSHDetailInfoCard asset={agentAsset()} sshTunnelName={noopTunnel} />);

    expect(await screen.findByText("System Agent")).toBeInTheDocument();
    expect(screen.getByText(AGENT_FP)).toBeInTheDocument();
    // 认证类型在连接段与 Agent 段各出现一次。
    expect(screen.getAllByText("asset.authAgent").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("agentSource.statusOk")).toBeInTheDocument(); // 可用
    expect(screen.getByText("ssh-ed25519")).toBeInTheDocument();
    expect(screen.getByText("dev key")).toBeInTheDocument();
  });

  it("身份缺失:显示指纹与'身份缺失',不显示过期的密钥类型/备注元数据", async () => {
    agentDetail = { availability: "missing", type: undefined, comment: undefined };
    render(<SSHDetailInfoCard asset={agentAsset()} sshTunnelName={noopTunnel} />);

    expect(await screen.findByText("System Agent")).toBeInTheDocument();
    expect(screen.getByText(AGENT_FP)).toBeInTheDocument();
    expect(screen.getByText("asset.agentIdentityMissing")).toBeInTheDocument();
    expect(screen.queryByText("ssh-ed25519")).not.toBeInTheDocument();
    expect(screen.queryByText("dev key")).not.toBeInTheDocument();
  });

  it("来源不可用:显示'不可用',不显示密钥类型/备注", async () => {
    agentDetail = { availability: "unavailable", type: undefined, comment: undefined };
    render(<SSHDetailInfoCard asset={agentAsset()} sshTunnelName={noopTunnel} />);

    expect(await screen.findByText("System Agent")).toBeInTheDocument();
    expect(screen.getByText("agentSource.statusUnavailable")).toBeInTheDocument();
    expect(screen.queryByText("ssh-ed25519")).not.toBeInTheDocument();
  });

  it("详情读取失败时仍显示已存指纹,不崩溃", async () => {
    agentDetailError = "source not found";
    render(<SSHDetailInfoCard asset={agentAsset()} sshTunnelName={noopTunnel} />);
    expect(await screen.findByText(AGENT_FP)).toBeInTheDocument();
  });
});

describe("DatabaseDetailInfoCard", () => {
  beforeEach(() => {
    refreshDatabaseDrivers();
    vi.mocked(ListDatabaseDrivers).mockResolvedValue(BUILTIN_DRIVERS);
  });

  it.each([
    ["sqlite", "SQLite"],
    ["mssql", "SQL Server"],
    ["mysql", "MySQL"],
  ])("driver row shows the descriptor display name for %s", async (id, name) => {
    const asset = makeAsset("database", { driver: id, host: "h", port: 1, username: "u" });
    const { findByText } = render(<DatabaseDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);
    expect(await findByText(name)).toBeInTheDocument();
  });

  it("renders database connection fields", async () => {
    const asset = makeAsset("database", {
      driver: "postgresql",
      host: "db.example.com",
      port: 5432,
      username: "admin",
      password: "secret",
      database: "mydb",
    });
    const { getByText, findByText } = render(<DatabaseDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);
    expect(await findByText("PostgreSQL")).toBeInTheDocument();
    expect(getByText("db.example.com:5432")).toBeInTheDocument();
    expect(getByText("admin")).toBeInTheDocument();
    expect(getByText("mydb")).toBeInTheDocument();
  });

  it("masks password field", () => {
    const asset = makeAsset("database", {
      driver: "mysql",
      host: "db.example.com",
      port: 3306,
      username: "admin",
      password: "supersecret",
    });
    const { container, queryByText } = render(<DatabaseDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);
    const view = within(container);
    expect(view.getByText("\u25CF\u25CF\u25CF\u25CF\u25CF\u25CF")).toBeInTheDocument();
    expect(queryByText("supersecret")).not.toBeInTheDocument();
  });

  it("shows SSH tunnel when present", () => {
    const tunnelFn = vi.fn((id?: number) => (id === 3 ? "bastion" : null));
    const asset = makeAsset("database", {
      driver: "mysql",
      host: "db.local",
      port: 3306,
      username: "root",
      ssh_asset_id: 3,
    });
    const { getByText } = render(<DatabaseDetailInfoCard asset={asset} sshTunnelName={tunnelFn} />);
    expect(getByText("bastion")).toBeInTheDocument();
  });

  it("lists the driver's non-password driver fields after the built-in connection info", async () => {
    vi.mocked(ListDatabaseDrivers).mockResolvedValue([...BUILTIN_DRIVERS, EXT_DRIVER]);
    const asset = makeAsset("database", {
      driver: "extdb",
      host: "db.internal",
      port: 7357,
      username: "app",
      database: "sales",
      driver_options: {
        service_name: "ORCL",
        wallet_password: "STORED-CIPHERTEXT",
        role: "sysdba",
        native_encryption: true,
      },
    });
    render(<DatabaseDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);

    const serviceName = await screen.findByText("Service name");
    expect(screen.getByText("ORCL")).toBeInTheDocument();
    expect(screen.getByText("Role")).toBeInTheDocument();
    expect(screen.getByText("sysdba")).toBeInTheDocument();
    expect(screen.getByText("Native encryption")).toBeInTheDocument();
    // Built-in connection info comes first.
    const database = screen.getByText("sales");
    expect(database.compareDocumentPosition(serviceName) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Password-type fields are not listed at all, not even masked.
    expect(screen.queryByText("Wallet password")).not.toBeInTheDocument();
    expect(screen.queryByText("STORED-CIPHERTEXT")).not.toBeInTheDocument();
    // Declared but unset fields are not listed.
    expect(screen.queryByText("Fetch size")).not.toBeInTheDocument();
  });
});

describe("RedisDetailInfoCard", () => {
  it("renders redis connection fields", () => {
    const asset = makeAsset("redis", {
      host: "redis.example.com",
      port: 6379,
      username: "default",
      password: "redispw",
      database: 2,
    });
    const { getByText } = render(<RedisDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);
    expect(getByText("redis.example.com:6379")).toBeInTheDocument();
    expect(getByText("default")).toBeInTheDocument();
    expect(getByText("2")).toBeInTheDocument();
  });

  it("masks password field", () => {
    const asset = makeAsset("redis", {
      host: "redis.local",
      port: 6379,
      password: "topsecret",
    });
    const { container, queryByText } = render(<RedisDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);
    const view = within(container);
    expect(view.getByText("\u25CF\u25CF\u25CF\u25CF\u25CF\u25CF")).toBeInTheDocument();
    expect(queryByText("topsecret")).not.toBeInTheDocument();
  });

  it("cluster mode: shows node list instead of host, no database, no host:port line", () => {
    const asset = makeAsset("redis", {
      mode: "cluster",
      nodes: ["10.0.0.1:7001", "10.0.0.2:7001"],
      username: "admin",
    });
    const { getByText, queryByText } = render(<RedisDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);
    expect(getByText("10.0.0.1:7001, 10.0.0.2:7001")).toBeInTheDocument();
    expect(getByText("admin")).toBeInTheDocument();
    expect(queryByText("0")).not.toBeInTheDocument(); // no database index line for cluster
  });

  it("sentinel mode: shows master name, sentinel node list, masked sentinel password", () => {
    const asset = makeAsset("redis", {
      mode: "sentinel",
      nodes: ["10.0.0.31:26379"],
      master_name: "mymaster",
      sentinel_username: "sentinel-admin",
      sentinel_password: "ENCRYPTED",
    });
    const { getByText, container } = render(<RedisDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);
    expect(getByText("mymaster")).toBeInTheDocument();
    expect(getByText("10.0.0.31:26379")).toBeInTheDocument();
    expect(getByText("sentinel-admin")).toBeInTheDocument();
    expect(within(container).getByText("●●●●●●")).toBeInTheDocument();
  });

  it("cluster/sentinel mode: shows node address mapping when present", () => {
    const asset = makeAsset("redis", {
      mode: "cluster",
      nodes: ["172.18.0.11:6379"],
      node_address_map: { "172.18.0.11:6379": "10.20.0.5:7001" },
    });
    const { getByText } = render(<RedisDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);
    expect(getByText("172.18.0.11:6379 = 10.20.0.5:7001")).toBeInTheDocument();
  });
});

describe("MongoDBDetailInfoCard", () => {
  it("renders MongoDB fields with host:port", () => {
    const asset = makeAsset("mongodb", {
      host: "mongo.example.com",
      port: 27017,
      username: "mongouser",
      password: "mongopw",
      database: "testdb",
      auth_source: "admin",
    });
    const { getByText } = render(<MongoDBDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);
    expect(getByText("mongo.example.com:27017")).toBeInTheDocument();
    expect(getByText("mongouser")).toBeInTheDocument();
    expect(getByText("testdb")).toBeInTheDocument();
    expect(getByText("admin")).toBeInTheDocument();
  });

  it("shows URI when connection_uri is present", () => {
    const asset = makeAsset("mongodb", {
      connection_uri: "mongodb+srv://user:pass@cluster.example.com/mydb",
    });
    const { getByText } = render(<MongoDBDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);
    expect(getByText("mongodb+srv://user:pass@cluster.example.com/mydb")).toBeInTheDocument();
  });

  it("masks password field", () => {
    const asset = makeAsset("mongodb", {
      host: "mongo.local",
      port: 27017,
      password: "secretpw",
    });
    const { container, queryByText } = render(<MongoDBDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);
    const view = within(container);
    expect(view.getByText("\u25CF\u25CF\u25CF\u25CF\u25CF\u25CF")).toBeInTheDocument();
    expect(queryByText("secretpw")).not.toBeInTheDocument();
  });
});

describe("SerialDetailInfoCard", () => {
  it("renders serial configuration fields", () => {
    const asset = makeAsset("serial", {
      port_path: "COM3",
      baud_rate: 115200,
      data_bits: 8,
      stop_bits: "1",
      parity: "none",
      flow_control: "hardware",
    });
    const { getByText } = render(<SerialDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);
    expect(getByText("COM3")).toBeInTheDocument();
    expect(getByText("115200")).toBeInTheDocument();
    expect(getByText("8")).toBeInTheDocument();
    expect(getByText("1")).toBeInTheDocument();
    expect(getByText("none")).toBeInTheDocument();
    expect(getByText("hardware")).toBeInTheDocument();
  });

  it("hides flow control when set to none", () => {
    const asset = makeAsset("serial", {
      port_path: "COM4",
      baud_rate: 9600,
      flow_control: "none",
    });
    const { queryByText } = render(<SerialDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);
    expect(queryByText("none")).not.toBeInTheDocument();
  });

  it("handles invalid JSON safely", () => {
    const asset = makeAsset("serial", {});
    asset.Config = "{";
    const { container } = render(<SerialDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("EtcdDetailInfoCard", () => {
  it("falls back to config ssh_asset_id", () => {
    const tunnelFn = vi.fn((id?: number) => (id === 4 ? "legacy-bastion" : null));
    const asset = makeAsset("etcd", { endpoints: ["10.0.0.10:2379"], ssh_asset_id: 4 });
    const { getByText } = render(<EtcdDetailInfoCard asset={asset} sshTunnelName={tunnelFn} />);
    expect(getByText("legacy-bastion")).toBeInTheDocument();
  });
});

describe("数据库族详情卡 proxy 展示", () => {
  const PROXY = { type: "socks5", host: "proxy.example.com", port: 1080, username: "proxyuser" };

  it("DatabaseDetailInfoCard 渲染 proxy", () => {
    const asset = makeAsset("database", { driver: "mysql", host: "db", port: 3306, username: "root", proxy: PROXY });
    const { getByText } = render(<DatabaseDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);
    expect(getByText("SOCKS5")).toBeInTheDocument();
    expect(getByText("proxy.example.com:1080")).toBeInTheDocument();
    expect(getByText("proxyuser")).toBeInTheDocument();
  });

  it.each([
    ["RedisDetailInfoCard", "redis", RedisDetailInfoCard, { host: "r", port: 6379 }],
    ["MongoDBDetailInfoCard", "mongodb", MongoDBDetailInfoCard, { host: "m", port: 27017 }],
    ["EtcdDetailInfoCard", "etcd", EtcdDetailInfoCard, { endpoints: ["10.0.0.10:2379"] }],
    ["KafkaDetailInfoCard", "kafka", KafkaDetailInfoCard, { brokers: ["b1:9092"] }],
  ] as Array<[string, string, ComponentType<DetailInfoCardProps>, Record<string, unknown>]>)(
    "%s 渲染 proxy",
    (_name, type, Card, config) => {
      const asset = makeAsset(type, { ...config, proxy: PROXY });
      const { getByText } = render(<Card asset={asset} sshTunnelName={noopTunnel} />);
      expect(getByText("proxy.example.com:1080")).toBeInTheDocument();
    }
  );

  it("无 proxy 不渲染代理段", () => {
    const asset = makeAsset("redis", { host: "r", port: 6379 });
    const { queryByText } = render(<RedisDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);
    expect(queryByText("proxy.example.com:1080")).not.toBeInTheDocument();
  });
});

describe("VNCDetailInfoCard", () => {
  it("shows the configured encryption policy and the compatible server default", () => {
    const configured = makeAsset("vnc", {
      host: "vnc.example.com",
      port: 5900,
      encryption: "always_maximum",
    });
    const { rerender } = render(<VNCDetailInfoCard asset={configured} sshTunnelName={noopTunnel} />);
    expect(screen.getByText("vnc.encryptionPolicy")).toBeInTheDocument();
    expect(screen.getByText("vnc.encryptionAlwaysMaximum")).toBeInTheDocument();

    rerender(<VNCDetailInfoCard asset={makeAsset("vnc", { host: "legacy.example.com" })} sshTunnelName={noopTunnel} />);
    expect(screen.getByText("vnc.encryptionServer")).toBeInTheDocument();
  });
});

describe("OSSDetailInfoCard", () => {
  it("渲染非机密字段,secret 打码,provider 展示为本地化标签", () => {
    const asset = makeAsset("oss", {
      provider: "aliyun-oss",
      endpoint: "oss-cn-hangzhou.aliyuncs.com",
      region: "cn-hangzhou",
      access_key_id: "AKIA",
      secret_access_key: "ENC",
      use_path_style: false,
      use_ssl: true,
    });
    const { getByText, queryByText } = render(<OSSDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);
    expect(getByText("oss-cn-hangzhou.aliyuncs.com")).toBeInTheDocument();
    expect(getByText("cn-hangzhou")).toBeInTheDocument();
    expect(getByText("AKIA")).toBeInTheDocument();
    expect(getByText("●●●●●●")).toBeInTheDocument(); // MASKED_SECRET
    expect(getByText("oss.form.providerAliyunOSS")).toBeInTheDocument(); // t mock 原样返回 key
    expect(queryByText("ENC")).not.toBeInTheDocument(); // 绝不渲染明文密文
  });

  it("托管凭证态(无 secret)不渲染 credential_id,也不渲染打码行", () => {
    const asset = makeAsset("oss", {
      provider: "minio",
      endpoint: "http://localhost:9000",
      access_key_id: "AKIA",
      credential_id: 42,
      use_path_style: true,
      use_ssl: false,
    });
    const { queryByText } = render(<OSSDetailInfoCard asset={asset} sshTunnelName={noopTunnel} />);
    expect(queryByText("42")).not.toBeInTheDocument(); // credential_id 绝不渲染
    expect(queryByText("●●●●●●")).not.toBeInTheDocument();
  });
});

// 资产的 sshTunnelId 字段是隧道的唯一来源：老配置里没写 config.ssh_asset_id 时，
// 每张详情卡仍要按资产字段解析出隧道名（此前各卡各写一条，契约相同、失败模式相同）。
describe("详情卡的 SSH 隧道来自资产字段", () => {
  beforeEach(() => {
    refreshDatabaseDrivers();
    vi.mocked(ListDatabaseDrivers).mockResolvedValue(BUILTIN_DRIVERS);
  });

  it.each([
    ["database", DatabaseDetailInfoCard, { driver: "mysql", host: "db.local", port: 3306, username: "root" }],
    ["redis", RedisDetailInfoCard, { host: "redis.local", port: 6379 }],
    ["mongodb", MongoDBDetailInfoCard, { host: "mongo.local", port: 27017 }],
    ["k8s", K8sDetailInfoCard, { kubeconfig: "apiVersion: v1" }],
    ["etcd", EtcdDetailInfoCard, { endpoints: ["10.0.0.10:2379"] }],
  ] as Array<[string, ComponentType<DetailInfoCardProps>, Record<string, unknown>]>)(
    "%s 详情卡在配置缺少 ssh_asset_id 时仍按资产的 sshTunnelId 显示隧道名",
    (type, Card, config) => {
      const tunnelFn = vi.fn((id?: number) => (id === 42 ? `${type}-bastion` : null));
      const asset = makeAssetWithTunnel(type, config, 42);
      const { getByText } = render(<Card asset={asset} sshTunnelName={tunnelFn} />);
      expect(getByText(`${type}-bastion`)).toBeInTheDocument();
    }
  );
});

// 后端老数据可能缺字段：每张详情卡都必须能吞下空配置，渲染不抛错。
describe("详情卡空配置容错", () => {
  beforeEach(() => {
    refreshDatabaseDrivers();
    vi.mocked(ListDatabaseDrivers).mockResolvedValue(BUILTIN_DRIVERS);
  });

  it.each([
    ["ssh", SSHDetailInfoCard],
    ["database", DatabaseDetailInfoCard],
    ["redis", RedisDetailInfoCard],
    ["mongodb", MongoDBDetailInfoCard],
    ["serial", SerialDetailInfoCard],
    ["oss", OSSDetailInfoCard],
  ] as Array<[string, ComponentType<DetailInfoCardProps>]>)("%s 详情卡渲染空配置不抛错", (type, Card) => {
    expect(() => render(<Card asset={makeAsset(type, {})} sshTunnelName={noopTunnel} />)).not.toThrow();
  });
});
