package system

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/cago-frame/cago/pkg/logger"
	wailsRuntime "github.com/wailsapp/wails/v2/pkg/runtime"
	"go.uber.org/zap"

	"github.com/opskat/opskat/internal/app/i18n"
	"github.com/opskat/opskat/internal/service/import_svc"
)

// dataChangedEvent 通知前端刷新资产/分组等业务数据。
const dataChangedEvent = "data:changed"

// 可在单元测试中替换的文件对话框钩子。
var (
	openImportFileDialog          = wailsRuntime.OpenFileDialog
	openMultipleImportFilesDialog = wailsRuntime.OpenMultipleFilesDialog
	saveImportTemplateDialog      = wailsRuntime.SaveFileDialog
)

// ImportExecuteRequest 统一第三方导入执行请求。
type ImportExecuteRequest struct {
	SessionID       string `json:"sessionId"`
	SelectedIndexes []int  `json:"selectedIndexes"`
	Passphrase      string `json:"passphrase"`
	ConflictPolicy  string `json:"conflictPolicy"`
	TargetGroupID   int64  `json:"targetGroupId"`
}

// ListImportSources 返回全部已注册的第三方导入源描述符（按稳定顺序排序）。
func (s *System) ListImportSources() []import_svc.ImporterDescriptor {
	return import_svc.ListImporters()
}

// DetectImportSource 探测指定导入源在本机存在的默认配置文件路径。
func (s *System) DetectImportSource(sourceID string) ([]string, error) {
	return import_svc.DetectSourcePaths(sourceID)
}

// MatchImportSourceByPaths 根据路径自动识别唯一匹配的导入源；未匹配返回 ("", nil)。
func (s *System) MatchImportSourceByPaths(paths []string) (string, error) {
	id, ok := import_svc.MatchImporterByPaths(paths)
	if !ok {
		return "", nil
	}
	return id, nil
}

// PreviewImport 预览指定第三方导入源：useDetected=true 时读取本机探测路径，
// 否则按源声明的多选/过滤器弹原生文件选择框（取消返回 nil, nil）。
func (s *System) PreviewImport(sourceID string, useDetected bool) (*import_svc.PreviewEnvelope, error) {
	lang := s.Lang()
	ctx := i18n.Ctx(s.requestCtx(), lang)
	log := logger.Ctx(ctx)

	imp, ok := import_svc.GetImporter(sourceID)
	if !ok {
		err := fmt.Errorf("%s", i18n.Pick(lang, "未知的导入源: "+sourceID, "unknown import source: "+sourceID))
		log.Error("import preview failed", zap.String("sourceID", sourceID), zap.Error(err))
		return nil, err
	}
	desc := imp.Descriptor()

	var paths []string
	var err error
	if useDetected {
		paths, err = import_svc.DetectSourcePaths(sourceID)
		if err != nil {
			log.Error("import preview detect failed", zap.String("sourceID", sourceID), zap.Error(err))
			return nil, err
		}
		if len(paths) == 0 {
			err = fmt.Errorf("%s", i18n.Pick(lang,
				"未在本机检测到默认配置文件，请手动选择文件",
				"no default config file detected on this machine; please choose a file manually"))
			log.Error("import preview failed", zap.String("sourceID", sourceID), zap.Bool("useDetected", true), zap.Error(err))
			return nil, err
		}
	} else {
		paths, err = s.pickImportFiles(lang, desc)
		if err != nil {
			log.Error("import preview file dialog failed", zap.String("sourceID", sourceID), zap.Error(err))
			return nil, err
		}
		if len(paths) == 0 {
			return nil, nil
		}
	}

	log.Info("import preview start",
		zap.String("sourceID", sourceID),
		zap.Bool("useDetected", useDetected),
		zap.Int("fileCount", len(paths)))

	files, err := readImportSourceFiles(lang, desc, paths)
	if err != nil {
		log.Error("import preview failed",
			zap.String("sourceID", sourceID),
			zap.Bool("useDetected", useDetected),
			zap.Int("fileCount", len(paths)),
			zap.Error(err))
		return nil, err
	}

	env, err := import_svc.PreviewSource(ctx, sourceID, files)
	if err != nil {
		log.Error("import preview failed",
			zap.String("sourceID", sourceID),
			zap.Bool("useDetected", useDetected),
			zap.Int("fileCount", len(files)),
			zap.Error(err))
		return nil, err
	}

	itemCount := 0
	if env.Preview != nil {
		itemCount = len(env.Preview.Items)
	}
	log.Info("import preview end",
		zap.String("sourceID", sourceID),
		zap.String("sessionID", env.SessionID),
		zap.Int("fileCount", len(files)),
		zap.Int("itemCount", itemCount))
	return env, nil
}

// PreviewImportPaths 预览前端拖拽或直接传入的本地文件路径。
// 当 sourceID 为空时按路径自动识别导入源。
func (s *System) PreviewImportPaths(sourceID string, paths []string) (*import_svc.PreviewEnvelope, error) {
	lang := s.Lang()
	ctx := i18n.Ctx(s.requestCtx(), lang)
	log := logger.Ctx(ctx)

	if len(paths) == 0 {
		err := fmt.Errorf("%s", i18n.Pick(lang, "请至少提供一个导入文件", "please provide at least one file to import"))
		log.Error("import preview paths failed", zap.String("sourceID", sourceID), zap.Error(err))
		return nil, err
	}

	resolvedSourceID := strings.TrimSpace(sourceID)
	if resolvedSourceID == "" {
		matched, ok := import_svc.MatchImporterByPaths(paths)
		if !ok {
			err := fmt.Errorf("%s", i18n.Pick(lang,
				"无法根据文件类型自动识别导入来源，请先选择导入源",
				"could not detect the import source from the dropped files; please select a source first"))
			log.Error("import preview paths failed", zap.Int("fileCount", len(paths)), zap.Error(err))
			return nil, err
		}
		resolvedSourceID = matched
	}

	imp, ok := import_svc.GetImporter(resolvedSourceID)
	if !ok {
		err := fmt.Errorf("%s", i18n.Pick(lang, "未知的导入源: "+resolvedSourceID, "unknown import source: "+resolvedSourceID))
		log.Error("import preview paths failed", zap.String("sourceID", resolvedSourceID), zap.Error(err))
		return nil, err
	}

	log.Info("import preview paths start",
		zap.String("sourceID", resolvedSourceID),
		zap.Int("fileCount", len(paths)))

	files, err := readImportSourceFiles(lang, imp.Descriptor(), paths)
	if err != nil {
		log.Error("import preview paths failed",
			zap.String("sourceID", resolvedSourceID),
			zap.Int("fileCount", len(paths)),
			zap.Error(err))
		return nil, err
	}

	env, err := import_svc.PreviewSource(ctx, resolvedSourceID, files)
	if err != nil {
		log.Error("import preview paths failed",
			zap.String("sourceID", resolvedSourceID),
			zap.Int("fileCount", len(files)),
			zap.Error(err))
		return nil, err
	}

	itemCount := 0
	if env.Preview != nil {
		itemCount = len(env.Preview.Items)
	}
	log.Info("import preview paths end",
		zap.String("sourceID", resolvedSourceID),
		zap.String("sessionID", env.SessionID),
		zap.Int("fileCount", len(files)),
		zap.Int("itemCount", itemCount))
	return env, nil
}

// ExecuteImport 执行指定预览会话的资产导入，成功后若有资产写入则触发 data:changed 刷新前端。
func (s *System) ExecuteImport(req ImportExecuteRequest) (*import_svc.ImportResult, error) {
	lang := s.Lang()
	ctx := i18n.Ctx(s.requestCtx(), lang)
	log := logger.Ctx(ctx)

	sessionID := strings.TrimSpace(req.SessionID)
	if sessionID == "" {
		err := fmt.Errorf("%s", i18n.Pick(lang, "导入会话无效，请重新选择文件预览", "invalid import session; please preview the file again"))
		log.Error("import execute failed", zap.Error(err))
		return nil, err
	}

	log.Info("import execute start",
		zap.String("sessionID", sessionID),
		zap.Int("selected", len(req.SelectedIndexes)),
		zap.String("conflictPolicy", req.ConflictPolicy),
		zap.Int64("targetGroupID", req.TargetGroupID))

	result, err := import_svc.ExecuteSession(ctx, sessionID, req.SelectedIndexes, import_svc.ImportOptions{
		Passphrase:     req.Passphrase,
		ConflictPolicy: req.ConflictPolicy,
		TargetGroupID:  req.TargetGroupID,
	})
	if err != nil {
		log.Error("import execute failed", zap.String("sessionID", sessionID), zap.Error(err))
		return nil, err
	}

	log.Info("import execute end",
		zap.String("sessionID", sessionID),
		zap.Int("total", result.Total),
		zap.Int("success", result.Success),
		zap.Int("skipped", result.Skipped),
		zap.Int("failed", result.Failed))

	if result.Success > 0 && (s.ctx != nil || s.emit != nil) {
		s.emitEvent(dataChangedEvent)
	}
	return result, nil
}

// CancelImportSession 释放前端关闭导入向导时残留的单槽会话缓存。
func (s *System) CancelImportSession(sessionID string) {
	import_svc.CancelSession(sessionID)
}

// DownloadImportTemplate 导出指定导入源的模板文件；用户取消保存返回 ("", nil)，成功返回保存路径。
func (s *System) DownloadImportTemplate(sourceID string) (string, error) {
	lang := s.Lang()
	ctx := i18n.Ctx(s.requestCtx(), lang)
	log := logger.Ctx(ctx)
	log.Info("import template download start", zap.String("sourceID", sourceID))

	data, defaultFilename, err := import_svc.Template(sourceID)
	if err != nil {
		log.Error("import template download failed", zap.String("sourceID", sourceID), zap.Error(err))
		return "", err
	}

	var filters []wailsRuntime.FileFilter
	if imp, ok := import_svc.GetImporter(sourceID); ok {
		filters = toWailsFileFilters(imp.Descriptor().FileFilters)
	}

	path, err := saveImportTemplateDialog(s.ctx, wailsRuntime.SaveDialogOptions{
		Title:           i18n.Pick(lang, "保存导入模板", "Save import template"),
		DefaultFilename: defaultFilename,
		Filters:         filters,
	})
	if err != nil {
		err = fmt.Errorf("%s: %w", i18n.Pick(lang, "打开保存对话框失败", "open save file dialog"), err)
		log.Error("import template download failed", zap.String("sourceID", sourceID), zap.Error(err))
		return "", err
	}
	if path == "" {
		log.Info("import template download end", zap.String("sourceID", sourceID), zap.Bool("saved", false))
		return "", nil
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		err = fmt.Errorf("%s: %w", i18n.Pick(lang, "写入模板文件失败", "write template file"), err)
		log.Error("import template download failed", zap.String("sourceID", sourceID), zap.Bool("saved", false), zap.Error(err))
		return "", err
	}

	log.Info("import template download end",
		zap.String("sourceID", sourceID),
		zap.Bool("saved", true),
		zap.Int("sizeBytes", len(data)))
	return path, nil
}

func (s *System) pickImportFiles(lang string, desc import_svc.ImporterDescriptor) ([]string, error) {
	opts := wailsRuntime.OpenDialogOptions{
		Title:   i18n.Pick(lang, "选择导入文件", "Choose file to import"),
		Filters: toWailsFileFilters(desc.FileFilters),
	}
	if desc.MultiFile {
		paths, err := openMultipleImportFilesDialog(s.ctx, opts)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", i18n.Pick(lang, "打开文件对话框失败", "open file dialog"), err)
		}
		return paths, nil
	}
	path, err := openImportFileDialog(s.ctx, opts)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", i18n.Pick(lang, "打开文件对话框失败", "open file dialog"), err)
	}
	if path == "" {
		return nil, nil
	}
	return []string{path}, nil
}

func toWailsFileFilters(filters []import_svc.FileFilter) []wailsRuntime.FileFilter {
	if len(filters) == 0 {
		return nil
	}
	out := make([]wailsRuntime.FileFilter, len(filters))
	for i, f := range filters {
		out[i] = wailsRuntime.FileFilter{
			DisplayName: f.DisplayName,
			Pattern:     f.Pattern,
		}
	}
	return out
}

// readImportSourceFiles 校验每个路径为普通文件且不超大小上限后再读入内存。
func readImportSourceFiles(lang string, desc import_svc.ImporterDescriptor, paths []string) ([]import_svc.SourceFile, error) {
	if len(paths) == 0 {
		return nil, fmt.Errorf("%s", i18n.Pick(lang, "未提供导入文件", "no import file provided"))
	}
	if !desc.MultiFile && len(paths) > 1 {
		return nil, fmt.Errorf("%s", i18n.Pick(lang,
			fmt.Sprintf("导入源 %s 仅支持单个文件", desc.ID),
			fmt.Sprintf("import source %s only accepts a single file", desc.ID)))
	}

	files := make([]import_svc.SourceFile, 0, len(paths))
	var totalBytes int64
	maxMB := import_svc.MaxImportFileSize / (1 << 20)
	maxTotalMB := import_svc.MaxImportTotalSize / (1 << 20)

	for _, rawPath := range paths {
		p := strings.TrimSpace(rawPath)
		if p == "" {
			return nil, fmt.Errorf("%s", i18n.Pick(lang, "文件路径为空", "file path is empty"))
		}
		info, err := os.Stat(p) //nolint:gosec // user-selected or dropped file path
		if err != nil {
			return nil, fmt.Errorf("%s: %w", i18n.Pick(lang, "读取文件信息失败", "stat import file"), err)
		}
		if !info.Mode().IsRegular() {
			return nil, fmt.Errorf("%s: %s", i18n.Pick(lang, "仅支持导入普通文件", "only regular files can be imported"), filepath.Base(p))
		}
		if info.Size() > import_svc.MaxImportFileSize {
			return nil, fmt.Errorf("%s", i18n.Pick(lang,
				fmt.Sprintf("导入文件过大（超过 %d MB 上限）", maxMB),
				fmt.Sprintf("import file exceeds the %d MB limit", maxMB)))
		}
		if totalBytes+info.Size() > import_svc.MaxImportTotalSize {
			return nil, fmt.Errorf("%s", i18n.Pick(lang,
				fmt.Sprintf("导入文件总大小超过 %d MB 上限", maxTotalMB),
				fmt.Sprintf("total import size exceeds the %d MB limit", maxTotalMB)))
		}

		content, err := readRegularFileBounded(p, import_svc.MaxImportFileSize)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", i18n.Pick(lang, "读取文件失败", "read import file"), err)
		}
		if int64(len(content)) > import_svc.MaxImportFileSize {
			return nil, fmt.Errorf("%s", i18n.Pick(lang,
				fmt.Sprintf("导入文件过大（超过 %d MB 上限）", maxMB),
				fmt.Sprintf("import file exceeds the %d MB limit", maxMB)))
		}
		totalBytes += int64(len(content))
		if totalBytes > import_svc.MaxImportTotalSize {
			return nil, fmt.Errorf("%s", i18n.Pick(lang,
				fmt.Sprintf("导入文件总大小超过 %d MB 上限", maxTotalMB),
				fmt.Sprintf("total import size exceeds the %d MB limit", maxTotalMB)))
		}

		files = append(files, import_svc.SourceFile{
			Name:    p,
			Content: content,
		})
	}
	return files, nil
}

func readRegularFileBounded(path string, maxBytes int64) ([]byte, error) {
	f, err := os.Open(path) //nolint:gosec // validated regular file from dialog/drop/detect
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	return io.ReadAll(io.LimitReader(f, maxBytes+1))
}
