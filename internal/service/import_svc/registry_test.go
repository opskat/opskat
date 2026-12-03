package import_svc

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	. "github.com/smartystreets/goconvey/convey"
)

type stubCustomImporter struct {
	desc ImporterDescriptor
}

func (s stubCustomImporter) Descriptor() ImporterDescriptor { return s.desc }
func (s stubCustomImporter) Parse([]SourceFile, ParseOptions) (*ParsedBatch, error) {
	return &ParsedBatch{target: defaultSSHTarget}, nil
}

// stubCapableImporter 实现了本机探测与模板导出，但描述符里不声明能力标志
type stubCapableImporter struct {
	stubCustomImporter
}

func (stubCapableImporter) DetectDefaultPaths() []string { return []string{"/tmp/stub.conf"} }
func (stubCapableImporter) Template() ([]byte, string, error) {
	return []byte("tpl"), "stub.tpl", nil
}

func TestImporterRegistry(t *testing.T) {
	Convey("Importer 注册表契约与稳定排序", t, func() {
		Convey("内置 5 个导入源按固定顺序注册且描述符副本隔离", func() {
			list := ListImporters()
			So(len(list), ShouldBeGreaterThanOrEqualTo, 5)

			ids := make([]string, 0, len(list))
			for _, d := range list {
				ids = append(ids, d.ID)
			}
			So(ids[:5], ShouldResemble, []string{
				SourceIDSSHConfig,
				SourceIDTabby,
				SourceIDWindTerm,
				SourceIDRDPFile,
				SourceIDRDPExcel,
			})

			// 校验关键能力标志
			byID := make(map[string]ImporterDescriptor, len(list))
			for _, d := range list {
				byID[d.ID] = d
			}
			So(byID[SourceIDSSHConfig].AssetType, ShouldEqual, asset_entity.AssetTypeSSH)
			So(byID[SourceIDSSHConfig].CanDetect, ShouldBeTrue)
			So(byID[SourceIDSSHConfig].MultiFile, ShouldBeFalse)
			So(byID[SourceIDSSHConfig].NeedsSecret, ShouldBeFalse)
			So(byID[SourceIDSSHConfig].HasTemplate, ShouldBeFalse)

			So(byID[SourceIDTabby].CanDetect, ShouldBeTrue)
			So(byID[SourceIDTabby].NeedsSecret, ShouldBeTrue)
			So(byID[SourceIDTabby].Extensions, ShouldResemble, []string{".yaml", ".yml"})

			So(byID[SourceIDWindTerm].CanDetect, ShouldBeFalse)
			So(byID[SourceIDWindTerm].Extensions, ShouldResemble, []string{".sessions"})

			So(byID[SourceIDRDPFile].AssetType, ShouldEqual, asset_entity.AssetTypeRDP)
			So(byID[SourceIDRDPFile].MultiFile, ShouldBeTrue)
			So(byID[SourceIDRDPFile].Extensions, ShouldResemble, []string{".rdp"})

			So(byID[SourceIDRDPExcel].AssetType, ShouldEqual, asset_entity.AssetTypeRDP)
			So(byID[SourceIDRDPExcel].HasTemplate, ShouldBeTrue)
			So(byID[SourceIDRDPExcel].Extensions, ShouldResemble, []string{".xlsx"})

			// 篡改返回副本不影响注册表内部状态
			list[1].Extensions[0] = ".mutated"
			again := ListImporters()
			So(again[1].Extensions[0], ShouldEqual, ".yaml")
		})

		Convey("支持按 OCP 动态注册新导入源并在非法/重复注册时 panic", func() {
			custom := stubCustomImporter{desc: ImporterDescriptor{
				ID:         "custom_test_source",
				AssetType:  asset_entity.AssetTypeSSH,
				Extensions: []string{".custom"},
				Order:      999,
			}}
			RegisterImporter(custom)
			t.Cleanup(func() { unregisterImporter("custom_test_source") })

			got, ok := GetImporter("custom_test_source")
			So(ok, ShouldBeTrue)
			So(got.Descriptor().ID, ShouldEqual, "custom_test_source")

			matched, ok := MatchImporterByPaths([]string{"/tmp/demo.custom"})
			So(ok, ShouldBeTrue)
			So(matched, ShouldEqual, "custom_test_source")

			So(func() { RegisterImporter(custom) }, ShouldPanic)
			So(func() { RegisterImporter(nil) }, ShouldPanic)
			So(func() { RegisterImporter(stubCustomImporter{}) }, ShouldPanic)
		})

		Convey("能力标志由导入源是否实现探测 / 模板派生，不依赖描述符自报", func() {
			RegisterImporter(stubCapableImporter{stubCustomImporter{desc: ImporterDescriptor{ID: "capable_test_source", Order: 998}}})
			RegisterImporter(stubCustomImporter{desc: ImporterDescriptor{ID: "plain_test_source", Order: 999, CanDetect: true, HasTemplate: true}})
			t.Cleanup(func() {
				unregisterImporter("capable_test_source")
				unregisterImporter("plain_test_source")
			})

			byID := make(map[string]ImporterDescriptor)
			for _, d := range ListImporters() {
				byID[d.ID] = d
			}
			So(byID["capable_test_source"].CanDetect, ShouldBeTrue)
			So(byID["capable_test_source"].HasTemplate, ShouldBeTrue)
			So(byID["plain_test_source"].CanDetect, ShouldBeFalse)
			So(byID["plain_test_source"].HasTemplate, ShouldBeFalse)

			paths, err := DetectSourcePaths("capable_test_source")
			So(err, ShouldBeNil)
			So(paths, ShouldResemble, []string{"/tmp/stub.conf"})
			_, filename, err := Template("capable_test_source")
			So(err, ShouldBeNil)
			So(filename, ShouldEqual, "stub.tpl")

			paths, err = DetectSourcePaths("plain_test_source")
			So(err, ShouldBeNil)
			So(paths, ShouldBeEmpty)
			_, _, err = Template("plain_test_source")
			So(err, ShouldNotBeNil)
		})

		Convey("查询未知导入源返回 false / error", func() {
			_, ok := GetImporter("unknown_source")
			So(ok, ShouldBeFalse)

			_, err := DetectSourcePaths("unknown_source")
			So(err, ShouldNotBeNil)

			_, _, err = Template("unknown_source")
			So(err, ShouldNotBeNil)
		})
	})
}

func TestMatchImporterByPaths(t *testing.T) {
	Convey("按文件路径自动识别导入源", t, func() {
		cases := []struct {
			name   string
			paths  []string
			wantID string
			wantOK bool
		}{
			{"单个 .rdp", []string{"/tmp/prod.rdp"}, SourceIDRDPFile, true},
			{"多个 .rdp（支持多文件）", []string{"/tmp/a.rdp", "/tmp/b.RDP"}, SourceIDRDPFile, true},
			{"单个 .xlsx", []string{"C:\\docs\\servers.xlsx"}, SourceIDRDPExcel, true},
			{"多个 .xlsx（单文件源拒绝）", []string{"a.xlsx", "b.xlsx"}, "", false},
			{"混合扩展名拒绝", []string{"a.rdp", "b.xlsx"}, "", false},
			{"Tabby .yaml", []string{"/Users/me/Library/Application Support/tabby/config.yaml"}, SourceIDTabby, true},
			{"Tabby .YML 大小写不敏感", []string{"C:\\Users\\me\\Tabby\\config.YML"}, SourceIDTabby, true},
			{"WindTerm .sessions", []string{"/opt/windterm/user.sessions"}, SourceIDWindTerm, true},
			{"无扩展名 ~/.ssh/config", []string{"/home/ops/.ssh/config"}, SourceIDSSHConfig, true},
			{"Windows ssh config", []string{`C:\Users\ops\.ssh\config`}, SourceIDSSHConfig, true},
			{"ssh_config 文件名", []string{"/etc/ssh/ssh_config"}, SourceIDSSHConfig, true},
			{"未知扩展名", []string{"/tmp/readme.txt"}, "", false},
			{"空列表", nil, "", false},
			{"含空路径项", []string{""}, "", false},
		}

		for _, tc := range cases {
			Convey(tc.name, func() {
				id, ok := MatchImporterByPaths(tc.paths)
				So(ok, ShouldEqual, tc.wantOK)
				So(id, ShouldEqual, tc.wantID)
			})
		}
	})
}

func TestDetectDefaultPaths(t *testing.T) {
	Convey("默认配置文件路径探测", t, func() {
		existing := map[string]bool{}
		statFn := func(p string) (os.FileInfo, error) {
			if existing[p] {
				return nil, nil
			}
			return nil, os.ErrNotExist
		}

		Convey("Tabby 探测覆盖 darwin / windows / linux（含 XDG_CONFIG_HOME）", func() {
			macPath := filepath.Join("/Users/demo", "Library", "Application Support", "tabby", "config.yaml")
			existing[macPath] = true
			So(detectTabbyConfigPaths("darwin", "/Users/demo", "", "", statFn), ShouldResemble, []string{macPath})

			winPath := filepath.Join(`C:\Users\demo\AppData\Roaming`, "Tabby", "config.yaml")
			existing[winPath] = true
			So(detectTabbyConfigPaths("windows", "", `C:\Users\demo\AppData\Roaming`, "", statFn), ShouldResemble, []string{winPath})

			xdgPath := filepath.Join("/custom/xdg", "tabby", "config.yaml")
			linuxPath := filepath.Join("/home/demo", ".config", "tabby", "config.yaml")
			existing[xdgPath] = true
			existing[linuxPath] = true
			So(detectTabbyConfigPaths("linux", "/home/demo", "", "/custom/xdg", statFn), ShouldResemble, []string{xdgPath, linuxPath})
		})

		Convey("SSH Config 探测 ~/.ssh/config", func() {
			sshPath := filepath.Join("/home/ops", ".ssh", "config")
			existing[sshPath] = true
			So(detectSSHConfigPaths("/home/ops", statFn), ShouldResemble, []string{sshPath})
			So(detectSSHConfigPaths("/home/nobody", statFn), ShouldBeEmpty)
		})

		Convey("不支持探测的导入源返回空切片且不报错", func() {
			paths, err := DetectSourcePaths(SourceIDWindTerm)
			So(err, ShouldBeNil)
			So(paths, ShouldNotBeNil)
			So(paths, ShouldBeEmpty)
		})
	})
}

func TestTemplateAPI(t *testing.T) {
	Convey("统一 Template 导出入口", t, func() {
		Convey("rdp_excel 返回可解析的 xlsx 模板与建议文件名", func() {
			data, filename, err := Template(SourceIDRDPExcel)
			So(err, ShouldBeNil)
			So(filename, ShouldEqual, "rdp-import-template.xlsx")
			rows, err := parseRDPExcel(data)
			So(err, ShouldBeNil)
			So(len(rows), ShouldBeGreaterThan, 0)
		})

		Convey("无模板导入源返回明确错误", func() {
			for _, id := range []string{SourceIDSSHConfig, SourceIDTabby, SourceIDWindTerm, SourceIDRDPFile} {
				_, _, err := Template(id)
				So(err, ShouldNotBeNil)
			}
		})
	})
}
