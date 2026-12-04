package system

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	wailsRuntime "github.com/wailsapp/wails/v2/pkg/runtime"
	"go.uber.org/mock/gomock"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/pkg/dbutil"
	"github.com/opskat/opskat/internal/repository/asset_repo"
	"github.com/opskat/opskat/internal/repository/asset_repo/mock_asset_repo"
	"github.com/opskat/opskat/internal/service/import_svc"
)

func newImportTestSystem(t *testing.T) (*System, *[]string) {
	t.Helper()
	txCtx := dbutil.WithTransactionRunner(t.Context(), func(ctx context.Context, fn func(context.Context) error) error {
		return fn(ctx)
	})
	s := New(txCtx, SkillContent{})
	var events []string
	s.emit = func(event string, _ ...any) {
		events = append(events, event)
	}
	return s, &events
}

func setupImportMockAssetRepo(t *testing.T) *mock_asset_repo.MockAssetRepo {
	t.Helper()
	ctrl := gomock.NewController(t)
	t.Cleanup(ctrl.Finish)
	mockRepo := mock_asset_repo.NewMockAssetRepo(ctrl)
	orig := asset_repo.Asset()
	asset_repo.RegisterAsset(mockRepo)
	t.Cleanup(func() { asset_repo.RegisterAsset(orig) })
	return mockRepo
}

func createSparseFile(t *testing.T, path string, size int64) {
	t.Helper()
	f, err := os.Create(path) //nolint:gosec // test temp dir
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(size); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestListImportSourcesAndMatchByPaths(t *testing.T) {
	s, _ := newImportTestSystem(t)

	sources := s.ListImportSources()
	if len(sources) < 5 {
		t.Fatalf("expected at least 5 built-in import sources, got %d", len(sources))
	}
	wantOrder := []string{
		import_svc.SourceIDSSHConfig,
		import_svc.SourceIDTabby,
		import_svc.SourceIDWindTerm,
		import_svc.SourceIDRDPFile,
		import_svc.SourceIDRDPExcel,
	}
	for i, want := range wantOrder {
		if sources[i].ID != want {
			t.Fatalf("source[%d].ID = %q, want %q", i, sources[i].ID, want)
		}
	}

	got, err := s.MatchImportSourceByPaths([]string{"/tmp/a.rdp", "/tmp/b.rdp"})
	if err != nil || got != import_svc.SourceIDRDPFile {
		t.Fatalf("MatchImportSourceByPaths(.rdp x2) = (%q, %v), want (%q, nil)", got, err, import_svc.SourceIDRDPFile)
	}

	got, err = s.MatchImportSourceByPaths([]string{"/home/ops/.ssh/config"})
	if err != nil || got != import_svc.SourceIDSSHConfig {
		t.Fatalf("MatchImportSourceByPaths(ssh config) = (%q, %v), want (%q, nil)", got, err, import_svc.SourceIDSSHConfig)
	}

	got, err = s.MatchImportSourceByPaths([]string{"/tmp/unknown.txt"})
	if err != nil || got != "" {
		t.Fatalf("MatchImportSourceByPaths(unknown) = (%q, %v), want (\"\", nil)", got, err)
	}
}

func TestPreviewImportPathsExecuteAndCancel(t *testing.T) {
	s, events := newImportTestSystem(t)
	mockRepo := setupImportMockAssetRepo(t)

	dir := t.TempDir()
	sshConfigPath := filepath.Join(dir, "config")
	if err := os.WriteFile(sshConfigPath, []byte("Host web-prod\n  HostName 10.0.1.5\n  Port 2222\n  User deploy\n"), 0o600); err != nil {
		t.Fatalf("write ssh config: %v", err)
	}

	// 1. 拖拽自动识别 sourceID == "" → 预览
	mockRepo.EXPECT().
		List(gomock.Any(), asset_repo.ListOptions{Type: asset_entity.AssetTypeSSH, GroupID: 0}).
		Return(nil, nil).Times(2)
	mockRepo.EXPECT().
		Create(gomock.Any(), gomock.AssignableToTypeOf(&asset_entity.Asset{})).
		DoAndReturn(func(_ context.Context, asset *asset_entity.Asset) error {
			asset.ID = 42
			return nil
		})

	env, err := s.PreviewImportPaths("", []string{sshConfigPath})
	if err != nil {
		t.Fatalf("PreviewImportPaths: %v", err)
	}
	if env.SourceID != import_svc.SourceIDSSHConfig || env.SessionID == "" {
		t.Fatalf("unexpected envelope: %+v", env)
	}
	if env.Preview == nil || len(env.Preview.Items) != 1 || env.Preview.Items[0].Name != "web-prod" {
		t.Fatalf("unexpected preview: %+v", env.Preview)
	}

	// 2. 执行导入，验证 data:changed 事件发出
	res, err := s.ExecuteImport(ImportExecuteRequest{
		SessionID:       env.SessionID,
		SelectedIndexes: []int{0},
		ConflictPolicy:  import_svc.ConflictPolicySkip,
	})
	if err != nil {
		t.Fatalf("ExecuteImport: %v", err)
	}
	if res.Success != 1 || res.Failed != 0 || res.Skipped != 0 {
		t.Fatalf("unexpected import result: %+v", res)
	}
	if len(*events) != 1 || (*events)[0] != dataChangedEvent {
		t.Fatalf("expected data:changed event once, got %v", *events)
	}

	// 3. 再次预览并调用 CancelImportSession → 后续 ExecuteImport 必须失败
	mockRepo.EXPECT().
		List(gomock.Any(), asset_repo.ListOptions{Type: asset_entity.AssetTypeSSH, GroupID: 0}).
		Return(nil, nil)
	env2, err := s.PreviewImportPaths(import_svc.SourceIDSSHConfig, []string{sshConfigPath})
	if err != nil {
		t.Fatalf("second PreviewImportPaths: %v", err)
	}
	s.CancelImportSession(env2.SessionID)
	if _, err := s.ExecuteImport(ImportExecuteRequest{SessionID: env2.SessionID, SelectedIndexes: []int{0}}); err == nil {
		t.Fatalf("expected canceled session to fail ExecuteImport")
	}
}

func TestImportBoundaryValidation(t *testing.T) {
	s, events := newImportTestSystem(t)
	dir := t.TempDir()

	// 空路径列表
	if _, err := s.PreviewImportPaths("", nil); err == nil {
		t.Fatalf("expected error on empty paths")
	}

	// 无法自动识别扩展名
	unknownFile := filepath.Join(dir, "notes.txt")
	if err := os.WriteFile(unknownFile, []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.PreviewImportPaths("", []string{unknownFile}); err == nil {
		t.Fatalf("expected error on unrecognized file extension")
	}

	// 目录不可作为普通文件导入
	if _, err := s.PreviewImportPaths(import_svc.SourceIDTabby, []string{dir}); err == nil || !strings.Contains(err.Error(), "普通文件") {
		t.Fatalf("expected regular-file error for directory, got %v", err)
	}

	// 单文件源传多文件
	f1 := filepath.Join(dir, "a.yaml")
	f2 := filepath.Join(dir, "b.yaml")
	_ = os.WriteFile(f1, []byte("profiles: []"), 0o600)
	_ = os.WriteFile(f2, []byte("profiles: []"), 0o600)
	if _, err := s.PreviewImportPaths(import_svc.SourceIDTabby, []string{f1, f2}); err == nil {
		t.Fatalf("expected error for multiple files on single-file source")
	}

	// 超出 20MB 单文件上限拒绝
	bigPath := filepath.Join(dir, "huge.yaml")
	createSparseFile(t, bigPath, import_svc.MaxImportFileSize+1)
	if _, err := s.PreviewImportPaths(import_svc.SourceIDTabby, []string{bigPath}); err == nil || !strings.Contains(err.Error(), "20 MB") {
		t.Fatalf("expected size-limit error, got %v", err)
	}

	// 多文件单个未超限但总大小超过 20MB 拒绝
	halfA := filepath.Join(dir, "a.rdp")
	halfB := filepath.Join(dir, "b.rdp")
	createSparseFile(t, halfA, import_svc.MaxImportTotalSize/2+1024)
	createSparseFile(t, halfB, import_svc.MaxImportTotalSize/2+1024)
	if _, err := s.PreviewImportPaths(import_svc.SourceIDRDPFile, []string{halfA, halfB}); err == nil || !strings.Contains(err.Error(), "总大小") {
		t.Fatalf("expected total-size-limit error, got %v", err)
	}

	// 空 SessionID
	if _, err := s.ExecuteImport(ImportExecuteRequest{}); err == nil {
		t.Fatalf("expected error on empty sessionId")
	}

	// 无默认探测路径的源启用 useDetected=true 返回明确错误
	if _, err := s.PreviewImport(import_svc.SourceIDWindTerm, true); err == nil {
		t.Fatalf("expected error when useDetected=true has no detected paths")
	}

	// 未知源
	if _, err := s.PreviewImport("not_exists", false); err == nil {
		t.Fatalf("expected error on unknown source")
	}
	if len(*events) != 0 {
		t.Fatalf("no data:changed should be emitted on validation errors, got %v", *events)
	}
}

func TestPreviewImportDialogAndDownloadTemplate(t *testing.T) {
	s, _ := newImportTestSystem(t)
	mockRepo := setupImportMockAssetRepo(t)
	dir := t.TempDir()

	prevOpenSingle := openImportFileDialog
	prevOpenMulti := openMultipleImportFilesDialog
	prevSave := saveImportTemplateDialog
	t.Cleanup(func() {
		openImportFileDialog = prevOpenSingle
		openMultipleImportFilesDialog = prevOpenMulti
		saveImportTemplateDialog = prevSave
	})

	// 用户取消单文件选择框返回 nil, nil
	openImportFileDialog = func(context.Context, wailsRuntime.OpenDialogOptions) (string, error) {
		return "", nil
	}
	env, err := s.PreviewImport(import_svc.SourceIDSSHConfig, false)
	if err != nil || env != nil {
		t.Fatalf("canceled dialog = (%+v, %v), want (nil, nil)", env, err)
	}

	// 多选 .rdp 文件走 OpenMultipleFilesDialog
	rdp1 := filepath.Join(dir, "srv1.rdp")
	rdp2 := filepath.Join(dir, "srv2.rdp")
	_ = os.WriteFile(rdp1, []byte("full address:s:10.0.0.1\nusername:s:ops\n"), 0o600)
	_ = os.WriteFile(rdp2, []byte("full address:s:10.0.0.2\nusername:s:ops\n"), 0o600)
	openMultipleImportFilesDialog = func(context.Context, wailsRuntime.OpenDialogOptions) ([]string, error) {
		return []string{rdp1, rdp2}, nil
	}
	mockRepo.EXPECT().
		List(gomock.Any(), asset_repo.ListOptions{Type: asset_entity.AssetTypeRDP, GroupID: 0}).
		Return(nil, nil)

	rdpEnv, err := s.PreviewImport(import_svc.SourceIDRDPFile, false)
	if err != nil {
		t.Fatalf("PreviewImport(rdp_file): %v", err)
	}
	if rdpEnv == nil || rdpEnv.SourceID != import_svc.SourceIDRDPFile || len(rdpEnv.Preview.Items) != 2 {
		t.Fatalf("unexpected rdp preview: %+v", rdpEnv)
	}
	s.CancelImportSession(rdpEnv.SessionID)

	// 模板下载：取消返回 ("", nil)
	saveImportTemplateDialog = func(context.Context, wailsRuntime.SaveDialogOptions) (string, error) {
		return "", nil
	}
	saved, err := s.DownloadImportTemplate(import_svc.SourceIDRDPExcel)
	if err != nil || saved != "" {
		t.Fatalf("canceled template save = (%q, %v), want (\"\", nil)", saved, err)
	}

	// 模板下载：成功写入 xlsx 并返回路径
	targetPath := filepath.Join(dir, "template.xlsx")
	saveImportTemplateDialog = func(_ context.Context, opts wailsRuntime.SaveDialogOptions) (string, error) {
		if opts.DefaultFilename != "rdp-import-template.xlsx" {
			t.Fatalf("unexpected default filename: %q", opts.DefaultFilename)
		}
		return targetPath, nil
	}
	saved, err = s.DownloadImportTemplate(import_svc.SourceIDRDPExcel)
	if err != nil || saved != targetPath {
		t.Fatalf("DownloadImportTemplate = (%q, %v), want (%q, nil)", saved, err, targetPath)
	}
	fi, err := os.Stat(targetPath)
	if err != nil || fi.Size() == 0 {
		t.Fatalf("expected non-empty template file, stat=(%v, %v)", fi, err)
	}

	// 不支持模板的导入源返回错误
	if _, err := s.DownloadImportTemplate(import_svc.SourceIDSSHConfig); err == nil {
		t.Fatalf("expected error for source without template")
	}
}

func TestPreviewDroppedNonSSHConfigNamedConfig(t *testing.T) {
	s, _ := newImportTestSystem(t)
	setupImportMockAssetRepo(t).EXPECT().
		List(gomock.Any(), gomock.Any()).
		Return(nil, nil).AnyTimes()

	kubeDir := filepath.Join(t.TempDir(), ".kube")
	if err := os.MkdirAll(kubeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	kubeConfig := filepath.Join(kubeDir, "config")
	if err := os.WriteFile(kubeConfig, []byte(`apiVersion: v1
kind: Config
clusters:
  - name: prod
    cluster:
      server: https://10.0.0.1:6443
contexts:
  - name: prod
    context:
      cluster: prod
      user: admin
current-context: prod
`), 0o600); err != nil {
		t.Fatal(err)
	}

	env, err := s.PreviewImportPaths("", []string{kubeConfig})
	if err == nil {
		t.Fatalf("expected dropped kubeconfig to be rejected, got empty preview %+v", env.Preview)
	}
}
