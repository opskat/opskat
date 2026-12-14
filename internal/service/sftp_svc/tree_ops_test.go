package sftp_svc

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pkg/sftp"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/opskat/opskat/internal/pkg/sftpio"
	"github.com/opskat/opskat/internal/pkg/sftpio/sftpiotest"
	"github.com/opskat/opskat/internal/pkg/transfer"
)

// packetRemove 是 SFTP 的 REMOVE 请求类型（draft-ietf-secsh-filexfer 第 3 节）。
const packetRemove byte = 13

// writeTreeWithOutsideLink 在 dir 下建 writeDirTree 的目录树，再放一个指向树外目录的符号链接。
// 递归删除只能删掉链接本身，不能顺着链接删到树外。
func writeTreeWithOutsideLink(t *testing.T, root, dir string) (outsideFile string) {
	t.Helper()
	writeDirTree(t, dir, dirTreeFiles)
	outside := filepath.Join(root, "outside")
	require.NoError(t, os.Mkdir(outside, 0o755))
	outsideFile = filepath.Join(outside, "keep.txt")
	require.NoError(t, os.WriteFile(outsideFile, []byte("keep"), 0o600))
	require.NoError(t, os.Symlink(outside, filepath.Join(dir, "d0", "link")))
	return outsideFile
}

func TestRemoveDirRemovesWholeTree(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "tree")
	outsideFile := writeTreeWithOutsideLink(t, root, dir)
	svc := newLatencyService(t, root, dirTreeRTT)

	start := time.Now()
	require.NoError(t, svc.RemoveDir(context.Background(), "s", sftpiotest.RemotePath(dir)))
	t.Logf("RemoveDir %d files @%s: %s", dirTreeFiles, dirTreeRTT, time.Since(start))

	_, err := os.Lstat(dir)
	require.ErrorIs(t, err, fs.ErrNotExist, "整棵树都要删掉")
	assert.Equal(t, "keep", readFile(t, outsideFile), "目录符号链接只删链接本身")
}

func TestRemoveDirKeepsSeveralRemovesInFlight(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "tree")
	writeDirTree(t, dir, dirTreeFiles)
	client, observed := sftpiotest.NewClient(t, root, packetRemove)
	svc := NewService(nil)
	svc.clients.Store("s", client)

	require.NoError(t, svc.RemoveDir(context.Background(), "s", sftpiotest.RemotePath(dir)))
	assert.Greaterf(t, observed.MaxInFlight(), 1, "同时在途的 REMOVE = %d：递归删除退化成了逐条往返", observed.MaxInFlight())
	_, err := os.Lstat(dir)
	require.ErrorIs(t, err, fs.ErrNotExist)
}

func TestRemoveDirReturnsFirstErrorAndKeepsAncestors(t *testing.T) {
	skipIfPermissionsIgnored(t)
	root := t.TempDir()
	dir := filepath.Join(root, "tree")
	writeDirTree(t, dir, dirTreeFiles)
	locked := filepath.Join(dir, "d0", "sub")
	require.NoError(t, os.Chmod(locked, 0o555)) // 目录不可写：其下文件删不掉
	t.Cleanup(func() { _ = os.Chmod(locked, 0o755) })
	svc := newLatencyService(t, root, dirTreeRTT)

	err := svc.RemoveDir(context.Background(), "s", sftpiotest.RemotePath(dir))
	// 子项失败的目录不得再被尝试删除：否则返回的会是"目录非空"之类的后继错误，而不是根因。
	require.ErrorIs(t, err, fs.ErrPermission, "第一个失败条目的错误必须原样返回")
	for _, p := range []string{locked, filepath.Dir(locked), dir} {
		info, statErr := os.Stat(p)
		require.NoError(t, statErr, "%s 的子项没删完，它必须保留", p)
		assert.True(t, info.IsDir())
	}
}

func TestRemoveDirStopsWhenCanceled(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "tree")
	writeDirTree(t, dir, dirTreeFiles)
	svc := newLatencyService(t, root, dirTreeRTT)

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	require.ErrorIs(t, svc.RemoveDir(ctx, "s", sftpiotest.RemotePath(dir)), context.Canceled)
	assert.Equal(t, dirTreeFiles, countFiles(t, dir), "已取消的删除一个条目都不能动")

	ctx, cancel = context.WithTimeout(context.Background(), 8*dirTreeRTT)
	defer cancel()
	err := svc.RemoveDir(ctx, "s", sftpiotest.RemotePath(dir))
	require.ErrorIs(t, err, context.DeadlineExceeded)
	after := countFiles(t, dir)
	time.Sleep(10 * dirTreeRTT)
	assert.Equal(t, after, countFiles(t, dir), "RemoveDir 返回后不得还有删除在进行")
	assert.Positive(t, after, "取消后不得把剩余条目删完")
}

func pasteDir(svc *Service, ctx context.Context, root string) error {
	return svc.Paste(ctx, PasteRequest{
		TargetSessionID: "s",
		TargetDir:       sftpiotest.RemotePath(root),
		Mode:            "copy",
		Items: []PasteItem{{
			SessionID: "s", Path: sftpiotest.RemotePath(filepath.Join(root, "src")), IsDir: true, TargetName: "dst",
		}},
	})
}

// openCounter 记录同时处于打开状态的源文件数的峰值：串行复制时它永远是 1。
type openCounter struct {
	remoteCopyClient
	mu        sync.Mutex
	open, max int
}

func (c *openCounter) Open(p string) (sftpio.ReadCloser, error) {
	f, err := c.remoteCopyClient.Open(p)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.open++
	c.max = max(c.max, c.open)
	return countedFile{ReadCloser: f, c: c}, nil
}

type countedFile struct {
	sftpio.ReadCloser
	c *openCounter
}

func (f countedFile) Close() error {
	f.c.mu.Lock()
	f.c.open--
	f.c.mu.Unlock()
	return f.ReadCloser.Close()
}

func TestCopyRemoteDirCopiesFilesConcurrently(t *testing.T) {
	root := t.TempDir()
	want := writeDirTree(t, filepath.Join(root, "src"), dirTreeFiles)
	require.NoError(t, os.Chmod(filepath.Join(root, "src", "d1"), 0o700))
	client, _, closeServer := newProbeClient(t, root, dirTreeRTT)
	t.Cleanup(func() { _ = client.Close(); closeServer() })
	src := &openCounter{remoteCopyClient: sftpCopyClient{client: client}}

	start := time.Now()
	require.NoError(t, copyRemoteDir(context.Background(), src, sftpCopyClient{client: client},
		sftpiotest.RemotePath(filepath.Join(root, "src")), sftpiotest.RemotePath(filepath.Join(root, "dst"))))
	t.Logf("copyRemoteDir %d files @%s: %s, max files open %d", dirTreeFiles, dirTreeRTT, time.Since(start), src.max)

	assert.Greater(t, src.max, 1, "文件之间的往返必须重叠")
	assert.LessOrEqual(t, src.max, transfer.Workers, "同时复制的文件数有上限")
	assertDirTree(t, filepath.Join(root, "dst"), want)
	info, err := os.Stat(filepath.Join(root, "dst", "d1"))
	require.NoError(t, err)
	assert.Equal(t, os.FileMode(0o700), info.Mode().Perm(), "子目录沿用源目录的权限")
}

func TestPasteDirectoryReturnsFileError(t *testing.T) {
	skipIfPermissionsIgnored(t)
	root := t.TempDir()
	writeDirTree(t, filepath.Join(root, "src"), dirTreeFiles)
	unreadable := filepath.Join(root, "src", "d0", "sub", "f04.txt")
	require.NoError(t, os.Chmod(unreadable, 0))
	t.Cleanup(func() { _ = os.Chmod(unreadable, 0o600) })
	svc := newLatencyService(t, root, dirTreeRTT)

	err := pasteDir(svc, context.Background(), root)
	require.ErrorIs(t, err, fs.ErrPermission, "失败文件的错误必须原样返回，而不是其余文件被取消的 context.Canceled")
	// 失败后其余文件停止由 TestRunTreeTasksStopsDispatchingAfterFirstError 覆盖：这里文件的处理顺序取决于
	// 远端 ReadDir 的返回顺序（随文件系统而变），失败的文件可能排在最后，复制了多少个说明不了什么。
	_, err = os.Stat(filepath.Join(root, "dst", "d0", "sub", "f04.txt"))
	assert.ErrorIs(t, err, fs.ErrNotExist, "失败的文件不得留下半成品")
}

func TestPasteDirectoryStopsWhenCanceled(t *testing.T) {
	root := t.TempDir()
	writeDirTree(t, filepath.Join(root, "src"), dirTreeFiles)
	svc := newLatencyService(t, root, dirTreeRTT)
	dst := filepath.Join(root, "dst")

	ctx, cancel := context.WithTimeout(context.Background(), 20*dirTreeRTT)
	defer cancel()
	require.ErrorIs(t, pasteDir(svc, ctx, root), context.DeadlineExceeded)
	after := countFiles(t, dst)
	time.Sleep(10 * dirTreeRTT)
	assert.Equal(t, after, countFiles(t, dst), "Paste 返回后不得还有文件在复制")
	assert.Less(t, after, dirTreeFiles, "取消后不得把剩余文件复制完")
}

func TestRunTreeTasksStopsDispatchingAfterFirstError(t *testing.T) {
	boom := errors.New("boom")
	var started atomic.Int32
	err := runTreeTasks(context.Background(), func(_ context.Context, spawn func(treeTask)) error {
		for i := range 200 {
			spawn(func(context.Context, func(treeTask)) error {
				started.Add(1)
				if i == 150 {
					return boom
				}
				time.Sleep(time.Millisecond)
				return nil
			})
		}
		return nil
	})
	require.ErrorIs(t, err, boom, "返回第一个失败任务的错误")
	assert.Less(t, int(started.Load()), 200, "失败之后排队中的任务不再开始")
}

// 逐步扩容的读法（io.ReadAll 从 512 字节起每次 ×1.5）在前 64KB 里每次读都不超过一个包，
// 只能一问一答地读十几轮；按 stat 大小一次给足缓冲区，整个文件的读请求同时在途。
func TestReadFilePipelinesReads(t *testing.T) {
	root := t.TempDir()
	body := make([]byte, 64<<10)
	_, err := rand.Read(body)
	require.NoError(t, err)
	file := filepath.Join(root, "small.bin")
	require.NoError(t, os.WriteFile(file, body, 0o600))
	client, observed := sftpiotest.NewClient(t, root, sftpiotest.PacketRead)
	svc := NewService(nil)
	svc.clients.Store("s", client)

	data, info, err := svc.ReadFile("s", sftpiotest.RemotePath(file))
	require.NoError(t, err)
	require.Equal(t, body, data)
	sum := sha256.Sum256(body)
	assert.Equal(t, fmt.Sprintf("%x", sum[:]), info.SHA256)
	assert.Greaterf(t, observed.MaxInFlight(), 1, "同时在途的读请求 = %d：ReadFile 退化成了逐包往返", observed.MaxInFlight())
}

// staleStatFS 让 Stat 报告的大小与实际内容不同，模拟 stat 之后、读取之前文件被改写。
type staleStatFS struct {
	content  []byte
	statSize int64
}

func (f staleStatFS) Fileread(*sftp.Request) (io.ReaderAt, error) {
	return bytes.NewReader(f.content), nil
}

func (f staleStatFS) Filelist(r *sftp.Request) (sftp.ListerAt, error) {
	return listerAt{staleFileInfo{name: filepath.Base(r.Filepath), size: f.statSize}}, nil
}

type listerAt []os.FileInfo

func (l listerAt) ListAt(dst []os.FileInfo, off int64) (int, error) {
	if off >= int64(len(l)) {
		return 0, io.EOF
	}
	n := copy(dst, l[off:])
	if n < len(dst) {
		return n, io.EOF
	}
	return n, nil
}

type staleFileInfo struct {
	name string
	size int64
}

func (i staleFileInfo) Name() string       { return i.name }
func (i staleFileInfo) Size() int64        { return i.size }
func (i staleFileInfo) Mode() os.FileMode  { return 0o644 }
func (i staleFileInfo) ModTime() time.Time { return time.Unix(0, 0) }
func (i staleFileInfo) IsDir() bool        { return false }
func (i staleFileInfo) Sys() any           { return nil }

func newStaleStatService(t *testing.T, fsys staleStatFS, limit int64) *Service {
	t.Helper()
	clientConn, serverConn := net.Pipe()
	handlers := sftp.InMemHandler()
	handlers.FileGet = fsys
	handlers.FileList = fsys
	server := sftp.NewRequestServer(serverConn, handlers)
	served := make(chan struct{})
	go func() {
		defer close(served)
		_ = server.Serve()
	}()
	client, err := sftp.NewClientPipe(clientConn, clientConn, sftpClientOptions()...)
	require.NoError(t, err)
	t.Cleanup(func() {
		_ = client.Close()
		_ = server.Close()
		<-served
	})
	svc := NewService(nil)
	svc.SetMaxReadFileSizeProvider(func() int64 { return limit })
	svc.clients.Store("s", client)
	return svc
}

func TestReadFileReturnsBytesWrittenAfterStat(t *testing.T) {
	content := bytes.Repeat([]byte("0123456789"), 3)
	svc := newStaleStatService(t, staleStatFS{content: content, statSize: 10}, 50)

	data, info, err := svc.ReadFile("s", "/grown.txt")
	require.NoError(t, err)
	assert.Equal(t, content, data, "文件在 stat 之后变长但仍未超限时，返回实际读到的全部字节")
	sum := sha256.Sum256(content)
	assert.Equal(t, fmt.Sprintf("%x", sum[:]), info.SHA256, "哈希覆盖实际字节")
}

func TestReadFileRejectsFileGrownPastLimit(t *testing.T) {
	svc := newStaleStatService(t, staleStatFS{content: bytes.Repeat([]byte("x"), 100), statSize: 10}, 50)

	_, _, err := svc.ReadFile("s", "/grown.txt")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "读取过程中超过大小上限")
}

func TestReadFileReturnsShrunkFile(t *testing.T) {
	svc := newStaleStatService(t, staleStatFS{content: []byte("abc"), statSize: 10}, 50)

	data, _, err := svc.ReadFile("s", "/shrunk.txt")
	require.NoError(t, err)
	assert.Equal(t, []byte("abc"), data)
}
