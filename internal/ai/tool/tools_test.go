package tool

import (
	"testing"

	"github.com/cago-frame/agents/agent"
	"github.com/cago-frame/agents/tool"
	. "github.com/smartystreets/goconvey/convey"
)

func TestTools_RegistryShape(t *testing.T) {
	Convey("Tools 返回的工具集与既定契约一致", t, func() {
		tools := Tools()

		// batch_exec 属于桌面端并行批量能力；spawn_agent 不属于 OpsKat 工具集。
		names := make(map[string]tool.Tool, len(tools))
		for _, t := range tools {
			names[t.Name()] = t
		}

		Convey("spawn_agent 不属于工具集", func() {
			So(names, ShouldNotContainKey, "spawn_agent")
		})

		expected := []string{
			// asset
			"list_assets", "get_asset",
			"list_groups", "get_group",
			// credential
			"list_credentials", "get_credential",
			// crud
			"put_asset", "put_group",
			"delete_asset", "delete_group",
			// exec
			"cp",
			"request_permission", "batch_exec",
			// unified
			"exec", "help", "get_asset_secret",
		}

		Convey("所有契约里的工具都注册了", func() {
			for _, name := range expected {
				So(names, ShouldContainKey, name)
			}
		})

		// ShouldContainKey 不检查穷尽性，所以单靠上面那条断言，删掉一批工具之后测试
		// 会反常地继续通过。这条数量断言是唯一能发现"注册了却没人知道"的检查——
		// run_serial_command 正是这样漂移了很久（注册着，却不在任何清单里，
		// 删除它的那一版才被补进 expected 记账）。删工具时必须同步改这里。
		Convey("没有清单之外的工具（穷尽性）", func() {
			// 比的是**去重后**的名字数（names 是按名字建的 map），不是 tools 的切片长度：
			// 同名重复注册会让切片长于 map，于是"N 个切片项 == N 个 expected 名字"仍然
			// 成立，却藏着一个没进清单的工具。
			So(len(names), ShouldEqual, len(expected))
			So(len(tools), ShouldEqual, len(names))
		})

		Convey("命令类工具标 Serial", func() {
			serialNames := []string{
				"cp",
				"request_permission",
				"exec",
				"put_asset", "put_group",
				"delete_asset", "delete_group",
				"get_asset_secret",
			}
			for _, name := range serialNames {
				st, ok := names[name].(agent.SerialTool)
				So(ok, ShouldBeTrue)
				So(st.Serial(), ShouldBeTrue)
			}
		})

		Convey("Schema 结构合法（type=object，必填字段存在）", func() {
			for _, t := range names {
				schema := t.Schema()
				So(schema.Type, ShouldEqual, "object")
				for _, req := range schema.Required {
					So(schema.Properties, ShouldContainKey, req)
				}
			}
		})
	})
}
