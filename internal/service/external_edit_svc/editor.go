package external_edit_svc

import (
	"fmt"
	"path/filepath"
	"runtime"
	"sort"
	"strings"

	"github.com/opskat/opskat/internal/bootstrap"
)

func (s *Service) osPresets() []rankedEditor {
	if s != nil && s.detectOSPresetsFn != nil {
		return s.detectOSPresetsFn()
	}
	return detectOSPresets()
}

func (s *Service) detectEditors(customEditors []bootstrap.ExternalEditorConfig, defaultID string) []Editor {
	osEntries := s.osPresets()
	ranked := make([]rankedEditor, 0, 1+len(osEntries)+len(customEditors))
	seen := make(map[string]struct{}, 1+len(osEntries)+len(customEditors))

	appEditor := builtInAppEditor()
	appEditor.Default = appEditor.ID == defaultID
	ranked = append(ranked, rankedEditor{
		editor:   appEditor,
		priority: builtInEditorPriority,
	})
	seen[appEditor.ID] = struct{}{}

	for _, entry := range osEntries {
		if _, ok := seen[entry.editor.ID]; ok {
			continue
		}
		entry.editor.Default = entry.editor.ID == defaultID
		ranked = append(ranked, entry)
		seen[entry.editor.ID] = struct{}{}
	}

	for _, editor := range customEditors {
		id := strings.TrimSpace(editor.ID)
		if id == "" {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		resolvedPath := strings.TrimSpace(editor.Path)
		available := false
		if validated, err := validateExecutable(resolvedPath); err == nil {
			resolvedPath = validated
			available = true
		}
		ranked = append(ranked, rankedEditor{
			editor: Editor{
				ID:        id,
				Name:      strings.TrimSpace(editor.Name),
				Path:      resolvedPath,
				Args:      cloneArgs(editor.Args),
				BuiltIn:   false,
				Available: available,
				Default:   id == defaultID,
			},
			priority: customEditorPriority,
		})
		seen[id] = struct{}{}
	}

	sort.SliceStable(ranked, func(i, j int) bool {
		if ranked[i].editor.Available != ranked[j].editor.Available {
			return ranked[i].editor.Available
		}
		if ranked[i].priority != ranked[j].priority {
			return ranked[i].priority < ranked[j].priority
		}
		return ranked[i].editor.Name < ranked[j].editor.Name
	})

	editors := make([]Editor, len(ranked))
	for i, entry := range ranked {
		editors[i] = entry.editor
	}
	return editors
}

func (s *Service) resolveEditor(requestedID string) (*Editor, error) {
	settings, err := s.GetSettings()
	if err != nil {
		return nil, err
	}
	targetID := strings.TrimSpace(requestedID)
	if targetID == "" {
		targetID = settings.DefaultEditorID
	}
	if targetID == "" {
		targetID = firstAvailableEditorID(settings.Editors)
	}
	for _, editor := range settings.Editors {
		if editor.ID != targetID {
			continue
		}
		if !editor.Available {
			return nil, fmt.Errorf("外部编辑器不可用: %s", editor.Name)
		}
		return &editor, nil
	}
	return nil, fmt.Errorf("未找到外部编辑器配置")
}

// resolveSessionEditor attempts a fresh lookup of the session's editor ID so
// path/args updates (or newly fixed preset detection) take effect on Recover
// and reread, falling back to the session's snapshotted editor metadata when
// the ID is no longer available.
func (s *Service) resolveSessionEditor(session *Session) Editor {
	fallback := Editor{
		ID:   session.EditorID,
		Name: session.EditorName,
		Path: session.EditorPath,
		Args: cloneArgs(session.EditorArgs),
	}
	if strings.TrimSpace(session.EditorID) == "" {
		return fallback
	}
	resolved, err := s.resolveEditor(session.EditorID)
	if err != nil || resolved == nil {
		return fallback
	}
	return *resolved
}

func (s *Service) normalizeCustomEditors(customEditors []bootstrap.ExternalEditorConfig) ([]bootstrap.ExternalEditorConfig, error) {
	normalized := make([]bootstrap.ExternalEditorConfig, 0, len(customEditors))
	seenIDs := reservedPresetIDs()
	seenNames := make(map[string]struct{}, len(customEditors))
	seenPaths := make(map[string]struct{}, len(customEditors))

	for idx, editor := range customEditors {
		editor.ID = strings.TrimSpace(editor.ID)
		editor.Name = strings.TrimSpace(editor.Name)
		editor.Path = strings.TrimSpace(editor.Path)
		editor.Args = trimArgs(editor.Args)
		if editor.ID == "" {
			editor.ID = fmt.Sprintf("custom-%d", idx+1)
		}
		if editor.Name == "" {
			return nil, fmt.Errorf("自定义编辑器名称不能为空")
		}
		if editor.Path == "" {
			return nil, fmt.Errorf("自定义编辑器路径不能为空")
		}
		if _, ok := seenIDs[editor.ID]; ok {
			return nil, fmt.Errorf("存在重复的编辑器 ID: %s", editor.ID)
		}
		nameKey := strings.ToLower(editor.Name)
		if _, ok := seenNames[nameKey]; ok {
			return nil, fmt.Errorf("存在重复的编辑器名称: %s", editor.Name)
		}
		pathKey := samePathKey(editor.Path)
		if _, ok := seenPaths[pathKey]; ok {
			return nil, fmt.Errorf("存在重复的编辑器路径: %s", editor.Path)
		}
		if err := validateCustomEditor(editor); err != nil {
			return nil, err
		}
		seenIDs[editor.ID] = struct{}{}
		seenNames[nameKey] = struct{}{}
		seenPaths[pathKey] = struct{}{}
		normalized = append(normalized, editor)
	}

	return normalized, nil
}

// builtInAppEditor 是应用内置编辑器条目：没有 Path，因此不参与可执行文件探测，直接标记为可用。
func builtInAppEditor() Editor {
	return Editor{
		ID:        builtInEditorID,
		Name:      "Built-in Editor",
		BuiltIn:   true,
		Available: true,
	}
}

func validateCustomEditor(editor bootstrap.ExternalEditorConfig) error {
	if _, err := validateExecutable(editor.Path); err != nil {
		return err
	}
	return nil
}

func validateExecutable(execPath string) (string, error) {
	return validateExecutableForOS(runtime.GOOS, execPath, osDetectFS{})
}

func samePath(a, b string) bool {
	return samePathForOS(runtime.GOOS, a, b)
}

func samePathForOS(targetOS, a, b string) bool {
	a = strings.TrimSpace(a)
	b = strings.TrimSpace(b)
	if a == "" || b == "" {
		return false
	}
	if targetOS == "windows" {
		return strings.EqualFold(cleanWindowsPath(a), cleanWindowsPath(b))
	}
	return filepath.Clean(a) == filepath.Clean(b)
}

func samePathKey(p string) string {
	if runtime.GOOS == "windows" {
		return strings.ToLower(cleanWindowsPath(p))
	}
	return filepath.Clean(strings.TrimSpace(p))
}

func containsAvailableEditor(editors []Editor, editorID string) bool {
	for _, editor := range editors {
		if editor.ID == editorID && editor.Available {
			return true
		}
	}
	return false
}

func containsEditorID(editors []Editor, editorID string) bool {
	for _, editor := range editors {
		if editor.ID == editorID {
			return true
		}
	}
	return false
}

// firstAvailableEditorID 只在没有任何其它可用编辑器时才回退到内置编辑器：
// 内置编辑器恒为可用，若参与常规回退，未显式设置过默认编辑器的用户会被从外部编辑器
// 静默切换到应用内编辑器。内置编辑器要成为默认项，必须由用户在设置里选中。
func firstAvailableEditorID(editors []Editor) string {
	builtInFallback := ""
	for _, editor := range editors {
		if !editor.Available {
			continue
		}
		if editor.ID == builtInEditorID {
			builtInFallback = editor.ID
			continue
		}
		return editor.ID
	}
	return builtInFallback
}
