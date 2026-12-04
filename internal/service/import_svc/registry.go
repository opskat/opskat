package import_svc

import (
	"fmt"
	"path/filepath"
	"sort"
	"strings"
	"sync"
)

// 内置第三方导入源 ID
const (
	SourceIDSSHConfig = "ssh_config"
	SourceIDTabby     = "tabby"
	SourceIDWindTerm  = "windterm"
	SourceIDRDPFile   = "rdp_file"
	SourceIDRDPExcel  = "rdp_excel"
)

// 导入输入安全上限（由读盘的 IPC 边界执行）
const (
	// MaxImportFileSize 单个导入文件大小上限（20 MiB）
	MaxImportFileSize = 20 << 20
	// MaxImportTotalSize 单次导入全部文件总大小上限（20 MiB）
	MaxImportTotalSize = 20 << 20
)

// FileFilter 导入文件选择对话框过滤器
type FileFilter struct {
	DisplayName string `json:"displayName"`
	Pattern     string `json:"pattern"`
}

// ImporterDescriptor 导入源元数据描述符（直接序列化给前端渲染统一源选择器）。
// CanDetect / HasTemplate 由 ListImporters 按导入源是否实现 defaultPathDetector / templateProvider 派生，
// 导入源自己的 Descriptor() 不必（也不应）填写。
type ImporterDescriptor struct {
	ID          string       `json:"id"`
	AssetType   string       `json:"assetType"`
	FileFilters []FileFilter `json:"fileFilters"`
	Extensions  []string     `json:"extensions"`
	MultiFile   bool         `json:"multiFile"`
	CanDetect   bool         `json:"canDetect"`
	NeedsSecret bool         `json:"needsSecret"`
	HasTemplate bool         `json:"hasTemplate"`
	Order       int          `json:"order"`
}

// SourceFile 单个待解析导入文件快照
type SourceFile struct {
	Name    string `json:"name"`
	Content []byte `json:"content"`
}

// ParseOptions 解析阶段的附加选项
type ParseOptions struct {
	Passphrase string `json:"passphrase,omitempty"`
}

// ParsedEntry 经由导入源解析并归一化后的单条资产记录。
// 连接字段只存在于类型专属载荷里，预览摘要与去重键都从载荷派生；资产类型由批次的导入目标决定。
type ParsedEntry struct {
	Index       int
	Name        string
	HasPassword bool
	GroupID     string
	GroupName   string
	GroupPath   []string
	Reason      string // 非空表示解析/校验失败，预览不可勾选、导入记失败
	Warning     string // 非致命告警提示（仍可导入）
	RefName     string // 二阶段引用回填名（如 SSH alias / Tabby profile 名）
	JumpHostRef string // 跳板机引用名

	payload importPayload // 解析失败的条目没有载荷
}

// importPayload 导入源解析出的类型专属数据载荷，由对应的导入目标消费。
type importPayload interface {
	// summary 返回预览展示用的连接摘要
	summary() entrySummary
}

// entrySummary 预览展示用的连接摘要
type entrySummary struct {
	Host     string
	Port     int
	Username string
	AuthType string
}

// summary 返回条目的连接摘要；解析失败、没有载荷的条目返回空摘要。
func (e *ParsedEntry) summary() entrySummary {
	if e.payload == nil {
		return entrySummary{}
	}
	return e.payload.summary()
}

// ParsedBatch 一次文件解析产出的批次结果
type ParsedBatch struct {
	Groups   []PreviewGroup
	Entries  []ParsedEntry
	HasVault bool

	target importTarget
}

// Importer 第三方导入源统一契约（遵循 OCP：新来源仅需实现并 RegisterImporter）。
// 本机探测、导入模板等可选能力通过下方的可选接口声明。
type Importer interface {
	Descriptor() ImporterDescriptor
	Parse(files []SourceFile, opts ParseOptions) (*ParsedBatch, error)
}

// defaultPathDetector 可选接口：导入源能在本机探测默认配置文件路径时实现（如 ~/.ssh/config）
type defaultPathDetector interface {
	DetectDefaultPaths() []string
}

// templateProvider 可选接口：导入源提供可下载的导入模板时实现，返回模板内容与建议文件名
type templateProvider interface {
	Template() ([]byte, string, error)
}

// pathMatcher 可选接口：当导入源需要基于文件名/路径而非扩展名识别拖拽文件时实现（如 ~/.ssh/config）
type pathMatcher interface {
	MatchPath(path string) bool
}

var (
	importerMu       sync.RWMutex
	importerRegistry = map[string]Importer{}
)

// RegisterImporter 注册导入源。重复 ID 或非法定义立即 panic（启动期编程错误）。
func RegisterImporter(imp Importer) {
	if imp == nil {
		panic("import_svc: importer must not be nil")
	}
	desc := imp.Descriptor()
	if strings.TrimSpace(desc.ID) == "" {
		panic("import_svc: importer ID must not be empty")
	}
	importerMu.Lock()
	defer importerMu.Unlock()
	if _, exists := importerRegistry[desc.ID]; exists {
		panic(fmt.Sprintf("import_svc: importer %q is already registered", desc.ID))
	}
	importerRegistry[desc.ID] = imp
}

// unregisterImporter 仅用于包内单测清理临时注册的测试导入源。
func unregisterImporter(id string) {
	importerMu.Lock()
	delete(importerRegistry, id)
	importerMu.Unlock()
}

// GetImporter 按 ID 获取已注册导入源。
func GetImporter(id string) (Importer, bool) {
	importerMu.RLock()
	defer importerMu.RUnlock()
	imp, ok := importerRegistry[id]
	return imp, ok
}

// ListImporters 返回所有已注册导入源的描述符，按 Order ASC, ID ASC 稳定排序。
func ListImporters() []ImporterDescriptor {
	importers := orderedImporters()
	out := make([]ImporterDescriptor, 0, len(importers))
	for _, imp := range importers {
		desc := cloneDescriptor(imp.Descriptor())
		_, desc.CanDetect = imp.(defaultPathDetector)
		_, desc.HasTemplate = imp.(templateProvider)
		out = append(out, desc)
	}
	return out
}

// DetectSourcePaths 探测指定导入源在本机存在的默认配置文件路径；不支持探测的导入源返回空列表。
func DetectSourcePaths(sourceID string) ([]string, error) {
	imp, ok := GetImporter(sourceID)
	if !ok {
		return nil, fmt.Errorf("未知的导入源: %s", sourceID)
	}
	detector, ok := imp.(defaultPathDetector)
	if !ok {
		return []string{}, nil
	}
	paths := detector.DetectDefaultPaths()
	if len(paths) == 0 {
		return []string{}, nil
	}
	out := make([]string, len(paths))
	copy(out, paths)
	return out, nil
}

// MatchImporterByPaths 根据用户拖拽/选择的文件路径自动识别唯一匹配的导入源。
// 多文件时仅匹配声明 MultiFile=true 且全部路径均匹配的导入源；混合或无法识别时返回 "", false。
func MatchImporterByPaths(paths []string) (string, bool) {
	if len(paths) == 0 {
		return "", false
	}
	cleaned := make([]string, 0, len(paths))
	for _, p := range paths {
		p = strings.TrimSpace(p)
		if p == "" {
			return "", false
		}
		cleaned = append(cleaned, p)
	}

	for _, imp := range orderedImporters() {
		desc := imp.Descriptor()
		if len(cleaned) > 1 && !desc.MultiFile {
			continue
		}
		if matchesAllPaths(imp, desc, cleaned) {
			return desc.ID, true
		}
	}
	return "", false
}

// Template 获取指定导入源的导入模板文件内容与建议文件名。
func Template(sourceID string) ([]byte, string, error) {
	imp, ok := GetImporter(sourceID)
	if !ok {
		return nil, "", fmt.Errorf("未知的导入源: %s", sourceID)
	}
	provider, ok := imp.(templateProvider)
	if !ok {
		return nil, "", fmt.Errorf("导入源 %s 不提供导入模板", sourceID)
	}
	return provider.Template()
}

func orderedImporters() []Importer {
	importerMu.RLock()
	importers := make([]Importer, 0, len(importerRegistry))
	for _, imp := range importerRegistry {
		importers = append(importers, imp)
	}
	importerMu.RUnlock()

	sort.Slice(importers, func(i, j int) bool {
		di, dj := importers[i].Descriptor(), importers[j].Descriptor()
		if di.Order != dj.Order {
			return di.Order < dj.Order
		}
		return di.ID < dj.ID
	})
	return importers
}

func cloneDescriptor(desc ImporterDescriptor) ImporterDescriptor {
	if desc.FileFilters != nil {
		filters := make([]FileFilter, len(desc.FileFilters))
		copy(filters, desc.FileFilters)
		desc.FileFilters = filters
	} else {
		desc.FileFilters = []FileFilter{}
	}
	if desc.Extensions != nil {
		exts := make([]string, len(desc.Extensions))
		copy(exts, desc.Extensions)
		desc.Extensions = exts
	} else {
		desc.Extensions = []string{}
	}
	return desc
}

func matchesAllPaths(imp Importer, desc ImporterDescriptor, paths []string) bool {
	matcher, hasCustomMatcher := imp.(pathMatcher)
	for _, p := range paths {
		ext := strings.ToLower(filepath.Ext(p))
		matched := false
		if ext != "" {
			for _, candidate := range desc.Extensions {
				if strings.EqualFold(candidate, ext) {
					matched = true
					break
				}
			}
		}
		if !matched && hasCustomMatcher {
			matched = matcher.MatchPath(p)
		}
		if !matched {
			return false
		}
	}
	return true
}

// validateSourceFiles 校验导入文件数量与导入源声明一致。
// 体积上限由读盘的 IPC 边界（internal/app/system/import.go）在读入内存时统一拦截。
func validateSourceFiles(desc ImporterDescriptor, files []SourceFile) error {
	if len(files) == 0 {
		return fmt.Errorf("未提供导入文件")
	}
	if !desc.MultiFile && len(files) > 1 {
		return fmt.Errorf("导入源 %s 仅支持单个文件", desc.ID)
	}
	return nil
}
