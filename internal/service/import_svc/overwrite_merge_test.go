package import_svc

import (
	"reflect"
	"testing"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	. "github.com/smartystreets/goconvey/convey"
)

// fillNonZero 用反射把结构体的每个字段（递归进指针、切片元素与嵌套结构体）填成非零值。
// 覆盖导入的保留断言据此遍历配置结构体的全部字段，以后给配置新增字段时自动纳入检查，
// 不需要同步维护一份「要保留的字段」清单。
func fillNonZero(t *testing.T, v reflect.Value, path string) {
	t.Helper()
	switch v.Kind() {
	case reflect.String:
		v.SetString("old-" + path)
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		v.SetInt(int64(100 + len(path)))
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		v.SetUint(uint64(100 + len(path)))
	case reflect.Float32, reflect.Float64:
		v.SetFloat(float64(100 + len(path)))
	case reflect.Bool:
		v.SetBool(true)
	case reflect.Pointer:
		v.Set(reflect.New(v.Type().Elem()))
		fillNonZero(t, v.Elem(), path)
	case reflect.Slice:
		s := reflect.MakeSlice(v.Type(), 1, 1)
		fillNonZero(t, s.Index(0), path+"[0]")
		v.Set(s)
	case reflect.Map:
		m := reflect.MakeMap(v.Type())
		key := reflect.New(v.Type().Key()).Elem()
		fillNonZero(t, key, path+".key")
		val := reflect.New(v.Type().Elem()).Elem()
		fillNonZero(t, val, path+".value")
		m.SetMapIndex(key, val)
		v.Set(m)
	case reflect.Struct:
		for i := 0; i < v.NumField(); i++ {
			field := v.Type().Field(i)
			if !field.IsExported() {
				t.Fatalf("fillNonZero: %s.%s 未导出，无法填充", path, field.Name)
			}
			fillNonZero(t, v.Field(i), path+"."+field.Name)
		}
	default:
		t.Fatalf("fillNonZero: %s 的类型 %s 尚未支持，请扩展填充器", path, v.Kind())
	}
}

// changedFieldsOutside 列出 got 与 want 之间取值不同、且不在 owned 内的顶层字段名。
func changedFieldsOutside(got, want any, owned map[string]bool) []string {
	gv, wv := reflect.ValueOf(got), reflect.ValueOf(want)
	var changed []string
	for i := 0; i < wv.NumField(); i++ {
		name := wv.Type().Field(i).Name
		if owned[name] {
			continue
		}
		if !reflect.DeepEqual(gv.Field(i).Interface(), wv.Field(i).Interface()) {
			changed = append(changed, name)
		}
	}
	return changed
}

func TestOverwriteMergeKeepsFieldsTheImportDoesNotOwn(t *testing.T) {
	Convey("覆盖导入只改导入源拥有的字段，其余配置（含以后新增的字段）原样保留", t, func() {
		Convey("SSH：不带认证材料、不声明路由的导入项只覆盖 Host/Port/Username", func() {
			var old asset_entity.SSHConfig
			fillNonZero(t, reflect.ValueOf(&old).Elem(), "SSHConfig")
			existing := &asset_entity.Asset{ID: 1, Name: "old", Type: asset_entity.AssetTypeSSH}
			So(existing.SetSSHConfig(&old), ShouldBeNil)

			entry := &ParsedEntry{Name: "new", payload: &sshImportPayload{
				Host: "10.9.9.9", Port: 2222, Username: "imported", AuthType: asset_entity.AuthTypePassword,
			}}
			So(sshImportTarget{}.MergeOverwrite(existing, entry, "new", 0), ShouldBeNil)

			got, err := existing.GetSSHConfig()
			So(err, ShouldBeNil)
			So(got.Host, ShouldEqual, "10.9.9.9")
			So(got.Port, ShouldEqual, 2222)
			So(got.Username, ShouldEqual, "imported")
			So(changedFieldsOutside(*got, old, map[string]bool{"Host": true, "Port": true, "Username": true}), ShouldBeEmpty)
		})

		Convey("RDP：只带连接地址的导入项只覆盖 Host/Port/Username/Domain", func() {
			var old asset_entity.RDPConfig
			fillNonZero(t, reflect.ValueOf(&old).Elem(), "RDPConfig")
			existing := &asset_entity.Asset{ID: 1, Name: "old", Type: asset_entity.AssetTypeRDP}
			So(existing.SetRDPConfig(&old), ShouldBeNil)

			entry := &ParsedEntry{Name: "new", payload: &rdpImportPayload{
				Host: "10.9.9.9", Port: 3390, Username: "imported", Domain: "NEWDOM",
			}}
			So(rdpImportTarget{}.MergeOverwrite(existing, entry, "new", 0), ShouldBeNil)

			got, err := existing.GetRDPConfig()
			So(err, ShouldBeNil)
			So(got.Host, ShouldEqual, "10.9.9.9")
			So(got.Port, ShouldEqual, 3390)
			So(got.Username, ShouldEqual, "imported")
			So(got.Domain, ShouldEqual, "NEWDOM")
			So(changedFieldsOutside(*got, old, map[string]bool{"Host": true, "Port": true, "Username": true, "Domain": true}), ShouldBeEmpty)
		})
	})
}
