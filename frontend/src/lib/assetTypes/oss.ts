import { lazy } from "react";
import { S3Icon } from "@/components/asset/brand-icons";
import { registerAssetType } from "./_register";

const OSSDetailInfoCard = lazy(() =>
  import("@/components/asset/detail/OSSDetailInfoCard").then((m) => ({ default: m.OSSDetailInfoCard }))
);
const OSSConfigSection = lazy(() =>
  import("@/components/asset/OSSConfigSection").then((m) => ({ default: m.OSSConfigSection }))
);

registerAssetType({
  type: "oss",
  icon: S3Icon,
  aliases: ["oss"],
  label: "nav.oss",
  category: "databases",
  // P3b-1 对象浏览器已落地：canConnect 开启双击/右键「连接」→ 通用 query 路径(App.tsx :287)。
  // canConnectInNewTab 保持 false —— 与其它 query 资产一致；新标签路径 handleConnectAssetInNewTab
  // 仅走 terminal connect(),对 query 资产会误路由(见 plan T8 决策,需要新标签需先改造该 handler)。
  canConnect: true,
  canConnectInNewTab: false,
  connectAction: "query",
  transferSourceKind: "oss",
  DetailInfoCard: OSSDetailInfoCard,
  ConfigSection: OSSConfigSection,
  testable: true,
  policy: {
    policyType: "oss",
    titleKey: "asset.ossPolicy",
    hintKey: "asset.ossPolicyHint",
    testPlaceholderKey: "asset.policyTestOSSPlaceholder",
    fields: [
      {
        key: "allow_list",
        labelKey: "asset.ossPolicyAllowList",
        placeholderKey: "asset.ossPolicyPlaceholder",
        variant: "allow",
      },
      {
        key: "deny_list",
        labelKey: "asset.ossPolicyDenyList",
        placeholderKey: "asset.ossPolicyPlaceholder",
        variant: "deny",
      },
    ],
  },
});
