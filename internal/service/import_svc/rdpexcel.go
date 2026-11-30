package import_svc

import (
	"bytes"
	"context"
	"fmt"
	"strconv"
	"strings"

	"github.com/xuri/excelize/v2"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
)

// Excel 安全解析上限（防 zip-bomb 与超大表 OOM）
const (
	MaxExcelUnzipSize    = 50 << 20 // 50 MiB 最大解压后总大小
	MaxExcelUnzipXMLSize = 16 << 20 // 16 MiB 单 XML 内存解压上限
	MaxExcelRows         = 5000     // 有效数据行上限
	MaxExcelScannedRows  = 50000    // 扫描物理行上限（防百万空行拖死）

	rdpExcelTemplateFilename = "rdp-import-template.xlsx"
)

func init() {
	RegisterImporter(rdpExcelImporter{})
}

type rdpExcelImporter struct{}

func (rdpExcelImporter) Descriptor() ImporterDescriptor {
	return ImporterDescriptor{
		ID:        SourceIDRDPExcel,
		AssetType: asset_entity.AssetTypeRDP,
		FileFilters: []FileFilter{
			{DisplayName: "Excel Files", Pattern: "*.xlsx"},
			{DisplayName: "All Files", Pattern: "*"},
		},
		Extensions:  []string{".xlsx"},
		MultiFile:   false,
		CanDetect:   false,
		NeedsSecret: false,
		HasTemplate: true,
		Order:       50,
	}
}

func (rdpExcelImporter) DetectDefaultPaths() []string {
	return nil
}

func (rdpExcelImporter) Template() ([]byte, string, error) {
	data, err := BuildRDPExcelTemplate()
	if err != nil {
		return nil, "", err
	}
	return data, rdpExcelTemplateFilename, nil
}

func (rdpExcelImporter) Parse(files []SourceFile, _ ParseOptions) (*ParsedBatch, error) {
	if len(files) == 0 {
		return nil, fmt.Errorf("未提供 RDP Excel 文件")
	}
	rows, err := parseRDPExcel(files[0].Content)
	if err != nil {
		return nil, err
	}

	groupSeen := make(map[string]bool)
	var groups []PreviewGroup
	entries := make([]ParsedEntry, 0, len(rows))

	for i, row := range rows {
		port := rdpRowPort(row)
		var groupPath []string
		if row.Group != "" {
			groupPath = []string{row.Group}
			if !groupSeen[row.Group] {
				groupSeen[row.Group] = true
				groups = append(groups, PreviewGroup{ID: row.Group, Name: row.Group})
			}
		}
		entries = append(entries, ParsedEntry{
			Index:       i,
			AssetType:   asset_entity.AssetTypeRDP,
			Name:        rdpRowName(row),
			Host:        row.Host,
			Port:        port,
			Username:    row.Username,
			AuthType:    asset_entity.AuthTypePassword,
			HasPassword: row.HasPassword,
			GroupID:     row.Group,
			GroupName:   row.Group,
			GroupPath:   groupPath,
			Reason:      row.Reason,
			payload: &rdpImportPayload{
				Host:          row.Host,
				Port:          port,
				Username:      row.Username,
				Domain:        row.Domain,
				Width:         row.Width,
				Height:        row.Height,
				Clipboard:     row.Clipboard,
				PlainPassword: row.Password,
			},
		})
	}

	return &ParsedBatch{
		Groups:  groups,
		Entries: entries,
		target:  defaultRDPTarget,
	}, nil
}

// rdpExcelColumns RDP Excel 导入的列别名表（表头单元格 normalize 后精确匹配）。
// 中文列名与常见英文列名均接受；未识别的列忽略。
var rdpExcelColumns = map[string]string{
	// 名称
	"名称": "name", "昵称": "name", "name": "name", "nickname": "name",
	// 地址
	"地址": "host", "主机": "host", "服务器": "host", "ip": "host", "host": "host", "address": "host", "server": "host",
	// 端口
	"端口": "port", "port": "port",
	// 用户名
	"用户名": "username", "账号": "username", "用户": "username", "username": "username", "user": "username",
	// 密码
	"密码": "password", "password": "password", "pwd": "password",
	// 域
	"域": "domain", "domain": "domain",
	// 分组
	"分组": "group", "组": "group", "group": "group",
	// 宽度
	"宽度": "width", "宽": "width", "width": "width",
	// 高度
	"高度": "height", "高": "height", "height": "height",
	// 剪贴板
	"剪贴板": "clipboard", "clipboard": "clipboard",
}

// rdpExcelRow 一行待导入的 RDP 数据（Excel 原始单元格文本 + 行级校验结果）
type rdpExcelRow struct {
	Name        string
	Host        string
	Port        int
	Username    string
	Password    string
	Domain      string
	Group       string
	Width       int
	Height      int
	Clipboard   bool
	HasPassword bool
	Reason      string // 非空表示该行字段非法或缺失，预览/导入均按失败处理
}

// normalizeExcelCell 表头匹配用：去空白、转小写
func normalizeExcelCell(s string) string {
	return strings.ToLower(strings.TrimSpace(s))
}

// parseExcelStrictInt 单元格严格整数解析：非纯整数（如 3390.9、abc）视为非法
func parseExcelStrictInt(s string) (int, bool) {
	i, err := strconv.Atoi(strings.TrimSpace(s))
	if err != nil {
		return 0, false
	}
	return i, true
}

// parseExcelBoolStrict 单元格布尔解析：是/否、true/false、1/0、yes/no、开/关；
// 无法识别返回 ok=false（不静默取默认值）
func parseExcelBoolStrict(s string) (value, ok bool) {
	switch normalizeExcelCell(s) {
	case "是", "true", "1", "yes", "y", "开":
		return true, true
	case "否", "false", "0", "no", "n", "关":
		return false, true
	default:
		return false, false
	}
}

// parseRDPExcel 流式安全解析 xlsx 数据：首个工作表，首行为表头，其余每行一个 RDP 连接。
// 全空行跳过；限制解压大小与最大行数以防 zip-bomb / 超大表耗尽内存。
func parseRDPExcel(data []byte) ([]rdpExcelRow, error) {
	return parseRDPExcelWithMaxRows(data, MaxExcelRows)
}

func parseRDPExcelWithMaxRows(data []byte, maxRows int) ([]rdpExcelRow, error) {
	if int64(len(data)) > MaxImportFileSize {
		return nil, fmt.Errorf("导入的 Excel 文件过大（超过 %d MB 上限）", MaxImportFileSize/(1<<20))
	}
	f, err := excelize.OpenReader(bytes.NewReader(data), excelize.Options{
		UnzipSizeLimit:    MaxExcelUnzipSize,
		UnzipXMLSizeLimit: MaxExcelUnzipXMLSize,
	})
	if err != nil {
		return nil, fmt.Errorf("打开 Excel 文件失败: %w", err)
	}
	defer func() { _ = f.Close() }()

	sheets := f.GetSheetList()
	if len(sheets) == 0 {
		return nil, fmt.Errorf("没有工作表：Excel 文件为空")
	}

	rowsIter, err := f.Rows(sheets[0])
	if err != nil {
		return nil, fmt.Errorf("读取工作表失败: %w", err)
	}
	defer func() { _ = rowsIter.Close() }()

	if !rowsIter.Next() {
		return nil, fmt.Errorf("没有数据行：首行应为表头（名称/分组/地址/端口/用户名/密码/域/宽度/高度/剪贴板），从第二行开始填写连接")
	}
	headerRow, err := rowsIter.Columns()
	if err != nil {
		return nil, fmt.Errorf("读取表头失败: %w", err)
	}

	// 表头 → 列号；同一逻辑字段出现多列时确定性报错（避免取值依赖 map 遍历顺序）
	colFields := make(map[int]string, len(headerRow))
	seenFields := make(map[string]bool, len(rdpExcelColumns))
	for col, cell := range headerRow {
		field, ok := rdpExcelColumns[normalizeExcelCell(cell)]
		if !ok {
			continue
		}
		if seenFields[field] {
			return nil, fmt.Errorf("表头字段重复：「%s」列出现多次，同一字段只能填写一列", strings.TrimSpace(cell))
		}
		seenFields[field] = true
		colFields[col] = field
	}
	if _, ok := hasColumn(colFields, "host"); !ok {
		return nil, fmt.Errorf("未识别到「地址」列：请使用模板表头（名称/分组/地址/端口/用户名/密码/域/宽度/高度/剪贴板）")
	}

	var parsed []rdpExcelRow
	scanned := 0
	for rowsIter.Next() {
		scanned++
		if scanned > MaxExcelScannedRows {
			return nil, fmt.Errorf("导入的 Excel 扫描行数超过上限（%d 行）", MaxExcelScannedRows)
		}
		row, err := rowsIter.Columns()
		if err != nil {
			return nil, fmt.Errorf("读取工作表数据行失败: %w", err)
		}
		cells := make(map[string]string, len(colFields))
		for col, field := range colFields {
			if col < len(row) {
				cells[field] = strings.TrimSpace(row[col])
			} else {
				cells[field] = ""
			}
		}
		// 全空行跳过
		empty := true
		for _, v := range cells {
			if v != "" {
				empty = false
				break
			}
		}
		if empty {
			continue
		}
		if len(parsed) >= maxRows {
			return nil, fmt.Errorf("导入的 Excel 数据行数超过上限（最多 %d 行）", maxRows)
		}
		parsed = append(parsed, parseRDPExcelRow(cells))
	}
	if err := rowsIter.Error(); err != nil {
		return nil, fmt.Errorf("读取工作表失败: %w", err)
	}
	if scanned == 0 {
		return nil, fmt.Errorf("没有数据行：首行应为表头（名称/分组/地址/端口/用户名/密码/域/宽度/高度/剪贴板），从第二行开始填写连接")
	}
	if len(parsed) == 0 {
		return nil, fmt.Errorf("没有有效数据行：全部数据行为空")
	}
	return parsed, nil
}

// parseRDPExcelRow 把一行单元格文本规范化为 rdpExcelRow：
// 地址列支持 host:port / [IPv6]:port（独立端口列非空时优先）；用户名支持 DOMAIN\user；
// 非法字段记入 Reason，不静默取默认值或截断。
func parseRDPExcelRow(cells map[string]string) rdpExcelRow {
	row := rdpExcelRow{
		Name:        cells["name"],
		Username:    cells["username"],
		Password:    cells["password"],
		Domain:      cells["domain"],
		Group:       cells["group"],
		HasPassword: cells["password"] != "",
		Clipboard:   true, // 剪贴板列留空时默认开启
	}
	invalid := func(reason string) {
		if row.Reason == "" {
			row.Reason = reason
		}
	}

	// 地址：复用 .rdp 的拆分规则（裸 IPv6 保持主机地址）
	host, embeddedPort, err := splitRDPAddress(cells["host"])
	if err != nil {
		invalid(err.Error())
		host = ""
	}
	row.Host = host
	row.Username, row.Domain = normalizeRDPUsername(cells["username"], cells["domain"])

	// 端口：独立端口列非空时优先，且必须是 1..65535 的严格整数
	if cells["port"] != "" {
		if p, ok := parseExcelStrictInt(cells["port"]); ok && p >= 1 && p <= 65535 {
			row.Port = p
		} else {
			invalid(fmt.Sprintf("端口无效: %s", cells["port"]))
		}
	} else {
		row.Port = embeddedPort
	}

	// 宽度/高度：非空时必须是 1..65535 的严格整数
	if cells["width"] != "" {
		if v, ok := parseExcelStrictInt(cells["width"]); ok && v >= 1 && v <= 65535 {
			row.Width = v
		} else {
			invalid(fmt.Sprintf("宽度无效: %s", cells["width"]))
		}
	}
	if cells["height"] != "" {
		if v, ok := parseExcelStrictInt(cells["height"]); ok && v >= 1 && v <= 65535 {
			row.Height = v
		} else {
			invalid(fmt.Sprintf("高度无效: %s", cells["height"]))
		}
	}

	// 剪贴板：非空时必须是受支持的布尔词
	if cells["clipboard"] != "" {
		if v, ok := parseExcelBoolStrict(cells["clipboard"]); ok {
			row.Clipboard = v
		} else {
			invalid(fmt.Sprintf("剪贴板无效: %s", cells["clipboard"]))
		}
	}

	if row.Username == "" {
		invalid("缺少用户名")
	}
	return row
}

func hasColumn(colFields map[int]string, field string) (int, bool) {
	for col, f := range colFields {
		if f == field {
			return col, true
		}
	}
	return 0, false
}

// RDPExcelPreviewResult RDP Excel 预览结果（保留旧类型供 Stage 1 兼容编译）
type RDPExcelPreviewResult struct {
	Preview  *PreviewResult `json:"preview"`
	SourceID string         `json:"sourceId"`
}

// RDPExcelImportSessionData 按 sourceID 取回预览阶段缓存的文件内容（委托给统一会话）
func RDPExcelImportSessionData(id string) ([]byte, bool) {
	sess, ok := defaultSessionStore.Get(id)
	if !ok || sess.SourceID != SourceIDRDPExcel || len(sess.Files) == 0 {
		return nil, false
	}
	return sess.Files[0].Content, true
}

// DeleteRDPExcelImportSession 释放导入会话缓存（委托给统一会话）
func DeleteRDPExcelImportSession(id string) {
	CancelSession(id)
}

// rdpRowName 行名称：优先「名称」列，缺省用地址
func rdpRowName(row rdpExcelRow) string {
	if row.Name != "" {
		return row.Name
	}
	return row.Host
}

// rdpRowPort 行端口：缺省 3389
func rdpRowPort(row rdpExcelRow) int {
	if row.Port > 0 {
		return row.Port
	}
	return 3389
}

// PreviewRDPExcel 解析 xlsx 数据，返回预览（不写数据库）并缓存导入会话。
// 保留旧签名作为统一 PreviewSource 的薄包装，供 Stage 1 期间 settings.go 兼容编译。
func PreviewRDPExcel(ctx context.Context, data []byte) (*RDPExcelPreviewResult, error) {
	env, err := PreviewSource(ctx, SourceIDRDPExcel, []SourceFile{{Name: "rdp.xlsx", Content: data}})
	if err != nil {
		return nil, err
	}
	return &RDPExcelPreviewResult{Preview: env.Preview, SourceID: env.SessionID}, nil
}

// ImportRDPExcelSelected 导入用户选中的 Excel 行为 RDP 资产。
// 保留旧签名作为新管道的薄包装，供 Stage 1 期间 settings.go 兼容编译。
func ImportRDPExcelSelected(ctx context.Context, data []byte, selectedIndexes []int, opts ImportOptions) (*ImportResult, error) {
	return executeImporter(ctx, rdpExcelImporter{}, []SourceFile{{Name: "rdp.xlsx", Content: data}}, selectedIndexes, opts)
}

// BuildRDPExcelTemplate 生成 RDP 批量导入模板 xlsx（含示例行与填写说明）
func BuildRDPExcelTemplate() ([]byte, error) {
	f := excelize.NewFile()
	defer func() { _ = f.Close() }()
	const sheet = "RDP"
	if err := f.SetSheetName("Sheet1", sheet); err != nil {
		return nil, err
	}

	headers := []string{"名称", "分组", "地址", "端口", "用户名", "密码", "域", "宽度", "高度", "剪贴板"}
	for col, h := range headers {
		cell, err := excelize.CoordinatesToCellName(col+1, 1)
		if err != nil {
			return nil, err
		}
		if err := f.SetCellValue(sheet, cell, h); err != nil {
			return nil, err
		}
	}
	demos := [][]interface{}{
		{"财务服务器", "生产环境", "192.168.1.60", 3389, "administrator", "Demo@123", "CORP", 1920, 1080, "是"},
		{"跳板机", "办公网", "10.0.0.15", nil, "ops", nil, nil, nil, nil, nil},
	}
	for r, demo := range demos {
		for col, v := range demo {
			if v == nil {
				continue
			}
			cell, err := excelize.CoordinatesToCellName(col+1, r+2)
			if err != nil {
				return nil, err
			}
			if err := f.SetCellValue(sheet, cell, v); err != nil {
				return nil, err
			}
		}
	}

	// 说明 sheet
	const helpSheet = "说明"
	if _, err := f.NewSheet(helpSheet); err != nil {
		return nil, err
	}
	notes := []string{
		"RDP 批量导入模板",
		"在 RDP 工作表按表头填写，一行一个连接；导入时在预览中勾选要导入的行。",
		"",
		"列说明：",
		"名称：资产显示名，可留空（缺省用地址）",
		"分组：可留空；不存在时会自动创建",
		"地址：必填，主机名或 IP，可带端口（如 10.0.0.1:3390）",
		"端口：可留空，默认 3389",
		"用户名：必填，支持 DOMAIN\\user 或配合「域」列",
		"密码：可留空；留空时保留已有资产的原密码",
		"域：Windows 域，可留空",
		"宽度/高度：远程桌面分辨率，可留空，默认 1280x720",
		"剪贴板：是/否，可留空，默认开启",
	}
	for i, note := range notes {
		cell, err := excelize.CoordinatesToCellName(1, i+1)
		if err != nil {
			return nil, err
		}
		if err := f.SetCellValue(helpSheet, cell, note); err != nil {
			return nil, err
		}
	}

	buf, err := f.WriteToBuffer()
	if err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
