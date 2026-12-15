package xfer_svc

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/pkg/sftp"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/opskat/opskat/internal/pkg/sftpio/sftpiotest"
	"github.com/opskat/opskat/internal/pkg/transfer"
	"github.com/opskat/opskat/internal/service/localfs_svc"
	"github.com/opskat/opskat/internal/service/oss_svc"
)

// fakeSFTPProvider 为每个测试会话提供独立的进程内真实 SFTP 服务端。
type fakeSFTPProvider struct {
	mu      sync.Mutex
	clients map[string]*sftp.Client
	roots   map[string]string
}

func newFakeSFTPProvider() *fakeSFTPProvider {
	return &fakeSFTPProvider{
		clients: make(map[string]*sftp.Client),
		roots:   make(map[string]string),
	}
}

func (p *fakeSFTPProvider) addSession(t *testing.T, sessionID string) string {
	t.Helper()
	root := t.TempDir()

	clientConn, serverConn := net.Pipe()
	server, err := sftp.NewServer(serverConn, sftp.WithServerWorkingDirectory(root))
	require.NoError(t, err)
	serverDone := make(chan error, 1)
	go func() { serverDone <- server.Serve() }()

	client, err := sftp.NewClientPipe(clientConn, clientConn,
		sftp.UseConcurrentReads(true),
		sftp.UseConcurrentWrites(true),
		sftp.MaxConcurrentRequestsPerFile(64),
	)
	require.NoError(t, err)
	t.Cleanup(func() {
		_ = client.Close()
		_ = server.Close()
		if err := <-serverDone; err != nil && !errors.Is(err, sftp.ErrSSHFxConnectionLost) {
			t.Errorf("SFTP server exited: %v", err)
		}
	})

	p.mu.Lock()
	p.clients[sessionID] = client
	p.roots[sessionID] = root
	p.mu.Unlock()
	return root
}

func (p *fakeSFTPProvider) Client(sessionID string) (*sftp.Client, error) {
	p.mu.Lock()
	c, ok := p.clients[sessionID]
	p.mu.Unlock()
	if !ok {
		return nil, fmt.Errorf("SSH 会话不存在: %s", sessionID)
	}
	return c, nil
}

func (p *fakeSFTPProvider) Remove(sessionID, remotePath string) error {
	c, err := p.Client(sessionID)
	if err != nil {
		return err
	}
	return c.Remove(remotePath)
}

func (p *fakeSFTPProvider) RemoveDir(ctx context.Context, sessionID, remotePath string) error {
	c, err := p.Client(sessionID)
	if err != nil {
		return err
	}
	return removeSFTPDirAll(ctx, c, remotePath)
}

func removeSFTPDirAll(ctx context.Context, c *sftp.Client, dir string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	infos, err := c.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, info := range infos {
		child := path.Join(dir, info.Name())
		if info.IsDir() && info.Mode()&os.ModeSymlink == 0 {
			if err := removeSFTPDirAll(ctx, c, child); err != nil {
				return err
			}
			continue
		}
		if err := c.Remove(child); err != nil {
			return err
		}
	}
	return c.RemoveDirectory(dir)
}

// fakeOSSClient 建模 oss_svc.Client 的真实分页交货顺序，跑真正的 oss_svc.ListObjectsWith。
type fakeOSSClient struct {
	oss_svc.Client
	objects map[string][]byte
}

func (c *fakeOSSClient) ListObjects(
	_ context.Context, _, prefix string, maxKeys int, continuationToken string,
) (*oss_svc.ListObjectsPage, error) {
	type entry struct {
		item     oss_svc.ObjectItem
		rolledUp bool
	}
	var page []entry
	lastPrefix := ""
	for _, k := range slices.Sorted(maps.Keys(c.objects)) {
		if !strings.HasPrefix(k, prefix) {
			continue
		}
		if i := strings.Index(k[len(prefix):], "/"); i >= 0 {
			commonPrefix := k[:len(prefix)+i+1]
			if commonPrefix == lastPrefix {
				continue
			}
			lastPrefix = commonPrefix
			page = append(page, entry{item: oss_svc.ObjectItem{Key: commonPrefix, IsPrefix: true}, rolledUp: true})
			continue
		}
		item := oss_svc.ObjectItem{Key: k, Size: int64(len(c.objects[k]))}
		item.IsPrefix = item.Size == 0 && strings.HasSuffix(k, "/")
		page = append(page, entry{item: item})
	}
	offset := 0
	if continuationToken != "" {
		var err error
		offset, err = strconv.Atoi(continuationToken)
		if err != nil {
			return nil, err
		}
	}
	if offset > len(page) {
		offset = len(page)
	}
	page = page[offset:]
	truncated := len(page) > maxKeys
	if truncated {
		page = page[:maxKeys]
	}
	out := make([]oss_svc.ObjectItem, 0, len(page))
	for _, e := range page {
		if !e.rolledUp {
			out = append(out, e.item)
		}
	}
	for _, e := range page {
		if e.rolledUp {
			out = append(out, e.item)
		}
	}
	res := &oss_svc.ListObjectsPage{Items: out, IsTruncated: truncated}
	if truncated {
		res.NextContinuationToken = strconv.Itoa(offset + len(page))
	}
	return res, nil
}

// fakeOSSProvider 支持多资产、多桶的内存对象存储替身。
type fakeOSSProvider struct {
	mu      sync.Mutex
	buckets map[int64]map[string]map[string][]byte // assetID -> bucket -> key -> data
	onGet   func(ctx context.Context, assetID int64, bucket, key string, data []byte) (io.ReadCloser, int64, error)
	putErr  error
}

func newFakeOSSProvider() *fakeOSSProvider {
	return &fakeOSSProvider{
		buckets: make(map[int64]map[string]map[string][]byte),
	}
}

func (f *fakeOSSProvider) seed(assetID int64, bucket, key string, data []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.buckets[assetID] == nil {
		f.buckets[assetID] = make(map[string]map[string][]byte)
	}
	if f.buckets[assetID][bucket] == nil {
		f.buckets[assetID][bucket] = make(map[string][]byte)
	}
	cp := make([]byte, len(data))
	copy(cp, data)
	f.buckets[assetID][bucket][key] = cp
}

func (f *fakeOSSProvider) getBytes(assetID int64, bucket, key string) ([]byte, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	b, ok := f.buckets[assetID][bucket][key]
	if !ok {
		return nil, false
	}
	cp := make([]byte, len(b))
	copy(cp, b)
	return cp, true
}

func (f *fakeOSSProvider) ListObjects(ctx context.Context, req *oss_svc.ListObjectsRequest) (*oss_svc.ListObjectsResult, error) {
	f.mu.Lock()
	snap := make(map[string][]byte)
	for k, v := range f.buckets[req.AssetID][req.Bucket] {
		snap[k] = v
	}
	f.mu.Unlock()
	return oss_svc.ListObjectsWith(ctx, &fakeOSSClient{objects: snap}, req.Bucket, req.Prefix, req.MaxKeys, req.ContinuationToken)
}

func (f *fakeOSSProvider) StatObject(_ context.Context, req *oss_svc.ObjectRequest) (*oss_svc.ObjectItem, error) {
	data, ok := f.getBytes(req.AssetID, req.Bucket, req.Key)
	if !ok {
		return nil, fmt.Errorf("object not found: %s/%s", req.Bucket, req.Key)
	}
	return &oss_svc.ObjectItem{Key: req.Key, Size: int64(len(data))}, nil
}

func (f *fakeOSSProvider) GetObject(ctx context.Context, assetID int64, bucket, key string) (io.ReadCloser, int64, error) {
	data, ok := f.getBytes(assetID, bucket, key)
	if !ok {
		return nil, 0, fmt.Errorf("object not found: %s/%s", bucket, key)
	}
	if f.onGet != nil {
		return f.onGet(ctx, assetID, bucket, key, data)
	}
	return io.NopCloser(bytes.NewReader(data)), int64(len(data)), nil
}

func (f *fakeOSSProvider) PutObject(ctx context.Context, assetID int64, bucket, key string, r io.Reader, _ int64, _ string) error {
	if f.putErr != nil {
		return f.putErr
	}
	data, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	f.seed(assetID, bucket, key, data)
	return nil
}

func (f *fakeOSSProvider) RemoveObject(_ context.Context, req *oss_svc.ObjectRequest) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.buckets[req.AssetID] != nil && f.buckets[req.AssetID][req.Bucket] != nil {
		delete(f.buckets[req.AssetID][req.Bucket], req.Key)
	}
	return nil
}

func (f *fakeOSSProvider) RemoveObjects(_ context.Context, req *oss_svc.RemoveObjectsRequest) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.buckets[req.AssetID] != nil && f.buckets[req.AssetID][req.Bucket] != nil {
		for _, k := range req.Keys {
			delete(f.buckets[req.AssetID][req.Bucket], k)
		}
	}
	return nil
}

// fakeTrasher 模拟本机废纸篓服务：记录收到的路径并在成功时移出原位置，避免污染宿主废纸篓。
type fakeTrasher struct {
	mu      sync.Mutex
	trashed []string
	failErr error
}

func (f *fakeTrasher) Trash(paths []string) []localfs_svc.TrashItemResult {
	f.mu.Lock()
	defer f.mu.Unlock()
	results := make([]localfs_svc.TrashItemResult, 0, len(paths))
	for _, p := range paths {
		res := localfs_svc.TrashItemResult{Path: p}
		if f.failErr != nil {
			res.Error = f.failErr.Error()
		} else {
			f.trashed = append(f.trashed, p)
			if err := os.RemoveAll(p); err != nil {
				res.Error = err.Error()
			}
		}
		results = append(results, res)
	}
	return results
}

func collectProgress() (func(transfer.Progress), *[]transfer.Progress) {
	var mu sync.Mutex
	var got []transfer.Progress
	return func(p transfer.Progress) {
		mu.Lock()
		got = append(got, p)
		mu.Unlock()
	}, &got
}

func assertProgressInvariants(t *testing.T, events []transfer.Progress, wantTotal int64) {
	t.Helper()
	require.NotEmpty(t, events, "至少要有一条进度事件")
	var prev int64
	for i, p := range events {
		assert.Equal(t, wantTotal, p.BytesTotal, "第 %d 条：BytesTotal 必须等于总量", i)
		assert.GreaterOrEqual(t, p.BytesDone, prev, "第 %d 条：BytesDone 必须单调递增", i)
		assert.LessOrEqual(t, p.BytesDone, p.BytesTotal, "第 %d 条：BytesDone 不得超过总量", i)
		prev = p.BytesDone
	}
	assert.Equal(t, wantTotal, events[len(events)-1].BytesDone, "末条进度 BytesDone 必须等于总量")
}

func TestEightCombinationsSingleFile(t *testing.T) {
	sftpProv := newFakeSFTPProvider()
	rootA := sftpProv.addSession(t, "sess-a")
	rootB := sftpProv.addSession(t, "sess-b")
	ossProv := newFakeOSSProvider()
	trasher := &fakeTrasher{}
	svc := New(sftpProv, ossProv, trasher)

	localDir := t.TempDir()
	payload := bytes.Repeat([]byte("opskat-xfer-payload-"), 2048)

	// 1. local -> ssh
	t.Run("local_to_ssh", func(t *testing.T) {
		src := filepath.Join(localDir, "up.bin")
		require.NoError(t, os.WriteFile(src, payload, 0o644))
		dstLocal := filepath.Join(rootA, "up.bin")

		onProg, events := collectProgress()
		res := svc.Run(context.Background(), "t-l2s", StartTransferRequest{
			Src:   Source{Kind: SourceKindLocal},
			Dst:   Source{Kind: SourceKindSSH, SessionID: "sess-a"},
			Items: []TransferItem{{SrcPath: src, DstPath: sftpiotest.RemotePath(dstLocal)}},
		}, onProg)
		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		assertProgressInvariants(t, *events, int64(len(payload)))
		got, err := os.ReadFile(filepath.Clean(dstLocal))
		require.NoError(t, err)
		assert.Equal(t, payload, got)
	})

	// 2. ssh -> local
	t.Run("ssh_to_local", func(t *testing.T) {
		srcRemote := filepath.Join(rootA, "down.bin")
		require.NoError(t, os.WriteFile(srcRemote, payload, 0o644))
		dst := filepath.Join(localDir, "down.bin")

		onProg, events := collectProgress()
		res := svc.Run(context.Background(), "t-s2l", StartTransferRequest{
			Src:   Source{Kind: SourceKindSSH, SessionID: "sess-a"},
			Dst:   Source{Kind: SourceKindLocal},
			Items: []TransferItem{{SrcPath: sftpiotest.RemotePath(srcRemote), DstPath: dst}},
		}, onProg)
		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		assertProgressInvariants(t, *events, int64(len(payload)))
		got, err := os.ReadFile(filepath.Clean(dst))
		require.NoError(t, err)
		assert.Equal(t, payload, got)
	})

	// 3. local -> oss
	t.Run("local_to_oss", func(t *testing.T) {
		src := filepath.Join(localDir, "to_oss.bin")
		require.NoError(t, os.WriteFile(src, payload, 0o644))

		onProg, events := collectProgress()
		res := svc.Run(context.Background(), "t-l2o", StartTransferRequest{
			Src:   Source{Kind: SourceKindLocal},
			Dst:   Source{Kind: SourceKindOSS, AssetID: 10, Bucket: "b1"},
			Items: []TransferItem{{SrcPath: src, DstPath: "uploads/to_oss.bin"}},
		}, onProg)
		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		assertProgressInvariants(t, *events, int64(len(payload)))
		got, ok := ossProv.getBytes(10, "b1", "uploads/to_oss.bin")
		require.True(t, ok)
		assert.Equal(t, payload, got)
	})

	// 4. oss -> local
	t.Run("oss_to_local", func(t *testing.T) {
		ossProv.seed(10, "b1", "downloads/from_oss.bin", payload)
		dst := filepath.Join(localDir, "from_oss.bin")

		onProg, events := collectProgress()
		res := svc.Run(context.Background(), "t-o2l", StartTransferRequest{
			Src:   Source{Kind: SourceKindOSS, AssetID: 10, Bucket: "b1"},
			Dst:   Source{Kind: SourceKindLocal},
			Items: []TransferItem{{SrcPath: "downloads/from_oss.bin", DstPath: dst}},
		}, onProg)
		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		assertProgressInvariants(t, *events, int64(len(payload)))
		got, err := os.ReadFile(filepath.Clean(dst))
		require.NoError(t, err)
		assert.Equal(t, payload, got)
	})

	// 5. ssh -> ssh（两个不同会话指向两个不同根目录）
	t.Run("ssh_to_ssh", func(t *testing.T) {
		srcRemote := filepath.Join(rootA, "relay.bin")
		require.NoError(t, os.WriteFile(srcRemote, payload, 0o644))
		dstRemote := filepath.Join(rootB, "relayed", "relay.bin")

		onProg, events := collectProgress()
		res := svc.Run(context.Background(), "t-s2s", StartTransferRequest{
			Src:   Source{Kind: SourceKindSSH, SessionID: "sess-a"},
			Dst:   Source{Kind: SourceKindSSH, SessionID: "sess-b"},
			Items: []TransferItem{{SrcPath: sftpiotest.RemotePath(srcRemote), DstPath: sftpiotest.RemotePath(dstRemote)}},
		}, onProg)
		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		assertProgressInvariants(t, *events, int64(len(payload)))
		got, err := os.ReadFile(filepath.Clean(dstRemote))
		require.NoError(t, err)
		assert.Equal(t, payload, got)
		// 验证确实写到了 sess-b 的根目录，而非 sess-a
		_, err = os.Stat(filepath.Join(rootA, "relayed", "relay.bin"))
		assert.True(t, os.IsNotExist(err))
	})

	// 6. ssh -> oss
	t.Run("ssh_to_oss", func(t *testing.T) {
		srcRemote := filepath.Join(rootA, "s2o.bin")
		require.NoError(t, os.WriteFile(srcRemote, payload, 0o644))

		onProg, events := collectProgress()
		res := svc.Run(context.Background(), "t-s2o", StartTransferRequest{
			Src:   Source{Kind: SourceKindSSH, SessionID: "sess-a"},
			Dst:   Source{Kind: SourceKindOSS, AssetID: 10, Bucket: "b1"},
			Items: []TransferItem{{SrcPath: sftpiotest.RemotePath(srcRemote), DstPath: "from_ssh/s2o.bin"}},
		}, onProg)
		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		assertProgressInvariants(t, *events, int64(len(payload)))
		got, ok := ossProv.getBytes(10, "b1", "from_ssh/s2o.bin")
		require.True(t, ok)
		assert.Equal(t, payload, got)
	})

	// 7. oss -> ssh
	t.Run("oss_to_ssh", func(t *testing.T) {
		ossProv.seed(10, "b1", "to_ssh/o2s.bin", payload)
		dstRemote := filepath.Join(rootB, "from_oss", "o2s.bin")

		onProg, events := collectProgress()
		res := svc.Run(context.Background(), "t-o2s", StartTransferRequest{
			Src:   Source{Kind: SourceKindOSS, AssetID: 10, Bucket: "b1"},
			Dst:   Source{Kind: SourceKindSSH, SessionID: "sess-b"},
			Items: []TransferItem{{SrcPath: "to_ssh/o2s.bin", DstPath: sftpiotest.RemotePath(dstRemote)}},
		}, onProg)
		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		assertProgressInvariants(t, *events, int64(len(payload)))
		got, err := os.ReadFile(filepath.Clean(dstRemote))
		require.NoError(t, err)
		assert.Equal(t, payload, got)
	})

	// 8. oss -> oss（同资产不同 bucket 与不同资产）
	t.Run("oss_to_oss_same_asset_diff_bucket", func(t *testing.T) {
		ossProv.seed(10, "b1", "src/a.bin", payload)

		onProg, events := collectProgress()
		res := svc.Run(context.Background(), "t-o2o-1", StartTransferRequest{
			Src:   Source{Kind: SourceKindOSS, AssetID: 10, Bucket: "b1"},
			Dst:   Source{Kind: SourceKindOSS, AssetID: 10, Bucket: "b2"},
			Items: []TransferItem{{SrcPath: "src/a.bin", DstPath: "dst/a.bin"}},
		}, onProg)
		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		assertProgressInvariants(t, *events, int64(len(payload)))
		got, ok := ossProv.getBytes(10, "b2", "dst/a.bin")
		require.True(t, ok)
		assert.Equal(t, payload, got)
	})

	t.Run("oss_to_oss_diff_asset", func(t *testing.T) {
		ossProv.seed(10, "b1", "cross/x.bin", payload)

		onProg, events := collectProgress()
		res := svc.Run(context.Background(), "t-o2o-2", StartTransferRequest{
			Src:   Source{Kind: SourceKindOSS, AssetID: 10, Bucket: "b1"},
			Dst:   Source{Kind: SourceKindOSS, AssetID: 20, Bucket: "other"},
			Items: []TransferItem{{SrcPath: "cross/x.bin", DstPath: "landed/x.bin"}},
		}, onProg)
		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		assertProgressInvariants(t, *events, int64(len(payload)))
		got, ok := ossProv.getBytes(20, "other", "landed/x.bin")
		require.True(t, ok)
		assert.Equal(t, payload, got)
	})
}

func TestFolderRecursiveTransfers(t *testing.T) {
	sftpProv := newFakeSFTPProvider()
	rootA := sftpProv.addSession(t, "sess-a")
	ossProv := newFakeOSSProvider()
	svc := New(sftpProv, ossProv, &fakeTrasher{})

	// local -> ssh 目录递归
	t.Run("local_to_ssh_dir", func(t *testing.T) {
		srcDir := filepath.Join(t.TempDir(), "proj")
		require.NoError(t, os.MkdirAll(filepath.Join(srcDir, "sub"), 0o755))
		require.NoError(t, os.WriteFile(filepath.Join(srcDir, "a.txt"), []byte("alpha"), 0o644))
		require.NoError(t, os.WriteFile(filepath.Join(srcDir, "sub", "b.txt"), []byte("bravo-123"), 0o644))

		dstDir := filepath.Join(rootA, "uploaded-proj")
		onProg, events := collectProgress()
		res := svc.Run(context.Background(), "dir-l2s", StartTransferRequest{
			Src:   Source{Kind: SourceKindLocal},
			Dst:   Source{Kind: SourceKindSSH, SessionID: "sess-a"},
			Items: []TransferItem{{SrcPath: srcDir, DstPath: sftpiotest.RemotePath(dstDir)}},
		}, onProg)
		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		assertProgressInvariants(t, *events, int64(len("alpha")+len("bravo-123")))

		gotA, err := os.ReadFile(filepath.Clean(filepath.Join(dstDir, "a.txt")))
		require.NoError(t, err)
		assert.Equal(t, "alpha", string(gotA))
		gotB, err := os.ReadFile(filepath.Clean(filepath.Join(dstDir, "sub", "b.txt")))
		require.NoError(t, err)
		assert.Equal(t, "bravo-123", string(gotB))
	})

	// ssh -> local 目录递归
	t.Run("ssh_to_local_dir", func(t *testing.T) {
		srcDir := filepath.Join(rootA, "remote-proj")
		require.NoError(t, os.MkdirAll(filepath.Join(srcDir, "nested"), 0o755))
		require.NoError(t, os.WriteFile(filepath.Join(srcDir, "root.txt"), []byte("root"), 0o644))
		require.NoError(t, os.WriteFile(filepath.Join(srcDir, "nested", "leaf.txt"), []byte("leaf-data"), 0o644))

		dstDir := filepath.Join(t.TempDir(), "downloaded-proj")
		onProg, events := collectProgress()
		res := svc.Run(context.Background(), "dir-s2l", StartTransferRequest{
			Src:   Source{Kind: SourceKindSSH, SessionID: "sess-a"},
			Dst:   Source{Kind: SourceKindLocal},
			Items: []TransferItem{{SrcPath: sftpiotest.RemotePath(srcDir), DstPath: dstDir}},
		}, onProg)
		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		assertProgressInvariants(t, *events, int64(len("root")+len("leaf-data")))

		gotRoot, err := os.ReadFile(filepath.Clean(filepath.Join(dstDir, "root.txt")))
		require.NoError(t, err)
		assert.Equal(t, "root", string(gotRoot))
		gotLeaf, err := os.ReadFile(filepath.Clean(filepath.Join(dstDir, "nested", "leaf.txt")))
		require.NoError(t, err)
		assert.Equal(t, "leaf-data", string(gotLeaf))
	})

	// ssh -> oss 目录递归
	t.Run("ssh_to_oss_dir", func(t *testing.T) {
		srcDir := filepath.Join(rootA, "ssh-tree")
		require.NoError(t, os.MkdirAll(filepath.Join(srcDir, "d1"), 0o755))
		require.NoError(t, os.WriteFile(filepath.Join(srcDir, "1.txt"), []byte("one"), 0o644))
		require.NoError(t, os.WriteFile(filepath.Join(srcDir, "d1", "2.txt"), []byte("two!!"), 0o644))

		onProg, events := collectProgress()
		res := svc.Run(context.Background(), "dir-s2o", StartTransferRequest{
			Src:   Source{Kind: SourceKindSSH, SessionID: "sess-a"},
			Dst:   Source{Kind: SourceKindOSS, AssetID: 1, Bucket: "bk"},
			Items: []TransferItem{{SrcPath: sftpiotest.RemotePath(srcDir), DstPath: "backup/ssh-tree"}},
		}, onProg)
		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		assertProgressInvariants(t, *events, int64(len("one")+len("two!!")))

		got1, ok := ossProv.getBytes(1, "bk", "backup/ssh-tree/1.txt")
		require.True(t, ok)
		assert.Equal(t, "one", string(got1))
		got2, ok := ossProv.getBytes(1, "bk", "backup/ssh-tree/d1/2.txt")
		require.True(t, ok)
		assert.Equal(t, "two!!", string(got2))
	})

	// oss -> local 前缀递归
	t.Run("oss_to_local_dir", func(t *testing.T) {
		ossProv.seed(1, "bk", "logs/2026/a.log", []byte("line-a"))
		ossProv.seed(1, "bk", "logs/2026/sub/b.log", []byte("line-b-extra"))

		dstDir := filepath.Join(t.TempDir(), "local-logs")
		onProg, events := collectProgress()
		res := svc.Run(context.Background(), "dir-o2l", StartTransferRequest{
			Src:   Source{Kind: SourceKindOSS, AssetID: 1, Bucket: "bk"},
			Dst:   Source{Kind: SourceKindLocal},
			Items: []TransferItem{{SrcPath: "logs/2026/", DstPath: dstDir}},
		}, onProg)
		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		assertProgressInvariants(t, *events, int64(len("line-a")+len("line-b-extra")))

		gotA, err := os.ReadFile(filepath.Clean(filepath.Join(dstDir, "a.log")))
		require.NoError(t, err)
		assert.Equal(t, "line-a", string(gotA))
		gotB, err := os.ReadFile(filepath.Clean(filepath.Join(dstDir, "sub", "b.log")))
		require.NoError(t, err)
		assert.Equal(t, "line-b-extra", string(gotB))
	})
}

func TestSymlinksSkippedAndReported(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("windows 创建符号链接需要特权")
	}

	sftpProv := newFakeSFTPProvider()
	rootA := sftpProv.addSession(t, "sess-a")
	svc := New(sftpProv, newFakeOSSProvider(), &fakeTrasher{})

	// 本机目录内含符号链接 + 顶层符号链接
	srcDir := filepath.Join(t.TempDir(), "with-links")
	require.NoError(t, os.MkdirAll(srcDir, 0o755))
	realFile := filepath.Join(srcDir, "real.txt")
	require.NoError(t, os.WriteFile(realFile, []byte("hello"), 0o644))
	innerLink := filepath.Join(srcDir, "inner-link")
	require.NoError(t, os.Symlink(realFile, innerLink))

	topLink := filepath.Join(t.TempDir(), "top-link")
	require.NoError(t, os.Symlink(realFile, topLink))

	dstDir := filepath.Join(rootA, "dst-dir")
	dstTop := filepath.Join(rootA, "dst-top")

	onProg, _ := collectProgress()
	res := svc.Run(context.Background(), "sym-1", StartTransferRequest{
		Src: Source{Kind: SourceKindLocal},
		Dst: Source{Kind: SourceKindSSH, SessionID: "sess-a"},
		Items: []TransferItem{
			{SrcPath: srcDir, DstPath: sftpiotest.RemotePath(dstDir)},
			{SrcPath: topLink, DstPath: sftpiotest.RemotePath(dstTop)},
		},
	}, onProg)
	require.NoError(t, res.Err)
	require.Empty(t, res.Failed)
	assert.ElementsMatch(t, []string{innerLink, topLink}, res.Skipped)

	// 真实文件已传，符号链接未落盘
	got, err := os.ReadFile(filepath.Clean(filepath.Join(dstDir, "real.txt")))
	require.NoError(t, err)
	assert.Equal(t, "hello", string(got))
	_, err = os.Lstat(filepath.Join(dstDir, "inner-link"))
	assert.True(t, os.IsNotExist(err))
	_, err = os.Lstat(dstTop)
	assert.True(t, os.IsNotExist(err))

	// SSH 侧目录内含符号链接 + 顶层符号链接
	remoteSrcDir := filepath.Join(rootA, "remote-with-links")
	require.NoError(t, os.MkdirAll(remoteSrcDir, 0o755))
	remoteReal := filepath.Join(remoteSrcDir, "ok.txt")
	require.NoError(t, os.WriteFile(remoteReal, []byte("remote-ok"), 0o644))
	remoteInnerLink := filepath.Join(remoteSrcDir, "sym-in")
	require.NoError(t, os.Symlink(remoteReal, remoteInnerLink))
	remoteTopLink := filepath.Join(rootA, "sym-top")
	require.NoError(t, os.Symlink(remoteReal, remoteTopLink))

	localDstDir := filepath.Join(t.TempDir(), "local-dst")
	localDstTop := filepath.Join(t.TempDir(), "local-top")
	res = svc.Run(context.Background(), "sym-ssh", StartTransferRequest{
		Src: Source{Kind: SourceKindSSH, SessionID: "sess-a"},
		Dst: Source{Kind: SourceKindLocal},
		Items: []TransferItem{
			{SrcPath: sftpiotest.RemotePath(remoteSrcDir), DstPath: localDstDir},
			{SrcPath: sftpiotest.RemotePath(remoteTopLink), DstPath: localDstTop},
		},
	}, onProg)
	require.NoError(t, res.Err)
	require.Empty(t, res.Failed)
	assert.ElementsMatch(t, []string{
		sftpiotest.RemotePath(remoteInnerLink),
		sftpiotest.RemotePath(remoteTopLink),
	}, res.Skipped)
	gotRemote, err := os.ReadFile(filepath.Clean(filepath.Join(localDstDir, "ok.txt")))
	require.NoError(t, err)
	assert.Equal(t, "remote-ok", string(gotRemote))
	_, err = os.Lstat(filepath.Join(localDstDir, "sym-in"))
	assert.True(t, os.IsNotExist(err))
}

func TestCancelStopsSubsequentItemsAndCleansPartial(t *testing.T) {
	ossProv := newFakeOSSProvider()
	ossProv.seed(1, "bk", "item1.bin", bytes.Repeat([]byte("A"), 64*1024))
	ossProv.seed(1, "bk", "item2.bin", []byte("second-item"))

	sftpProv := newFakeSFTPProvider()
	svc := New(sftpProv, ossProv, &fakeTrasher{})

	firstChunkRead := make(chan struct{})
	var once sync.Once
	ossProv.onGet = func(ctx context.Context, _ int64, _, key string, data []byte) (io.ReadCloser, int64, error) {
		if key == "item1.bin" {
			return &cancelBlockingReader{
				ctx:  ctx,
				data: data,
				onFirstRead: func() {
					once.Do(func() { close(firstChunkRead) })
				},
			}, int64(len(data)), nil
		}
		return io.NopCloser(bytes.NewReader(data)), int64(len(data)), nil
	}

	dstDir := t.TempDir()
	dst1 := filepath.Join(dstDir, "item1.bin")
	dst2 := filepath.Join(dstDir, "item2.bin")

	done := make(chan Result, 1)
	go func() {
		onProg, _ := collectProgress()
		done <- svc.Run(context.Background(), "cancel-1", StartTransferRequest{
			Src: Source{Kind: SourceKindOSS, AssetID: 1, Bucket: "bk"},
			Dst: Source{Kind: SourceKindLocal},
			Items: []TransferItem{
				{SrcPath: "item1.bin", DstPath: dst1},
				{SrcPath: "item2.bin", DstPath: dst2},
			},
		}, onProg)
	}()

	<-firstChunkRead
	svc.Cancel("cancel-1")
	res := <-done

	require.ErrorIs(t, res.Err, context.Canceled)
	// 后续项未写入
	_, err := os.Stat(dst2)
	assert.True(t, os.IsNotExist(err), "取消后不应写入后续项")
	// 正在写的半截文件与临时文件均被清理
	entries, err := os.ReadDir(dstDir)
	require.NoError(t, err)
	assert.Empty(t, entries, "取消后目标目录不应残留半截文件或临时文件")

	// 目标为 SSH 时取消同样清理远端临时文件且不写后续项
	rootSSH := sftpProv.addSession(t, "sess-cancel")
	firstSSHChunk := make(chan struct{})
	var sshOnce sync.Once
	ossProv.onGet = func(ctx context.Context, _ int64, _, key string, data []byte) (io.ReadCloser, int64, error) {
		if key == "item1.bin" {
			return &cancelBlockingReader{
				ctx:  ctx,
				data: data,
				onFirstRead: func() {
					sshOnce.Do(func() { close(firstSSHChunk) })
				},
			}, int64(len(data)), nil
		}
		return io.NopCloser(bytes.NewReader(data)), int64(len(data)), nil
	}
	sshDone := make(chan Result, 1)
	go func() {
		onProg, _ := collectProgress()
		sshDone <- svc.Run(context.Background(), "cancel-ssh", StartTransferRequest{
			Src: Source{Kind: SourceKindOSS, AssetID: 1, Bucket: "bk"},
			Dst: Source{Kind: SourceKindSSH, SessionID: "sess-cancel"},
			Items: []TransferItem{
				{SrcPath: "item1.bin", DstPath: sftpiotest.RemotePath(filepath.Join(rootSSH, "item1.bin"))},
				{SrcPath: "item2.bin", DstPath: sftpiotest.RemotePath(filepath.Join(rootSSH, "item2.bin"))},
			},
		}, onProg)
	}()
	<-firstSSHChunk
	svc.Cancel("cancel-ssh")
	sshRes := <-sshDone
	require.ErrorIs(t, sshRes.Err, context.Canceled)
	sshEntries, err := os.ReadDir(rootSSH)
	require.NoError(t, err)
	assert.Empty(t, sshEntries, "取消后远端目录不应残留半截文件或临时文件")
}

type cancelBlockingReader struct {
	ctx         context.Context
	data        []byte
	sentFirst   bool
	onFirstRead func()
}

func (r *cancelBlockingReader) Read(p []byte) (int, error) {
	if !r.sentFirst {
		r.sentFirst = true
		n := copy(p, r.data[:min(len(p), 1024)])
		r.onFirstRead()
		return n, nil
	}
	<-r.ctx.Done()
	return 0, r.ctx.Err()
}

func (r *cancelBlockingReader) Close() error { return nil }

func TestMoveSourceSemantics(t *testing.T) {
	sftpProv := newFakeSFTPProvider()
	rootA := sftpProv.addSession(t, "sess-a")
	ossProv := newFakeOSSProvider()

	t.Run("local_move_uses_trash_not_remove", func(t *testing.T) {
		trasher := &fakeTrasher{}
		svc := New(sftpProv, ossProv, trasher)

		src := filepath.Join(t.TempDir(), "cut.txt")
		require.NoError(t, os.WriteFile(src, []byte("move-me"), 0o644))
		dst := filepath.Join(rootA, "cut-landed.txt")

		onProg, _ := collectProgress()
		res := svc.Run(context.Background(), "mv-local", StartTransferRequest{
			Src:        Source{Kind: SourceKindLocal},
			Dst:        Source{Kind: SourceKindSSH, SessionID: "sess-a"},
			Items:      []TransferItem{{SrcPath: src, DstPath: sftpiotest.RemotePath(dst)}},
			MoveSource: true,
		}, onProg)
		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		assert.Equal(t, []string{src}, trasher.trashed, "本机剪切必须调用 Trash 服务")
		_, err := os.Stat(src)
		assert.True(t, os.IsNotExist(err))
		got, err := os.ReadFile(filepath.Clean(dst))
		require.NoError(t, err)
		assert.Equal(t, "move-me", string(got))
	})

	t.Run("local_trash_failure_reports_item_error_and_preserves_source", func(t *testing.T) {
		trasher := &fakeTrasher{failErr: errors.New("volume does not support trash")}
		svc := New(sftpProv, ossProv, trasher)

		src := filepath.Join(t.TempDir(), "keep.txt")
		require.NoError(t, os.WriteFile(src, []byte("keep-me"), 0o644))
		dst := filepath.Join(rootA, "keep-landed.txt")

		onProg, _ := collectProgress()
		res := svc.Run(context.Background(), "mv-trash-fail", StartTransferRequest{
			Src:        Source{Kind: SourceKindLocal},
			Dst:        Source{Kind: SourceKindSSH, SessionID: "sess-a"},
			Items:      []TransferItem{{SrcPath: src, DstPath: sftpiotest.RemotePath(dst)}},
			MoveSource: true,
		}, onProg)
		require.NoError(t, res.Err)
		require.Len(t, res.Failed, 1)
		assert.Contains(t, res.Failed[0].Error, "volume does not support trash")
		// 源文件保留，未改做永久删除
		_, err := os.Stat(src)
		require.NoError(t, err)
	})

	t.Run("failed_transfer_preserves_source_while_succeeded_item_deletes_source", func(t *testing.T) {
		trasher := &fakeTrasher{}
		svc := New(sftpProv, ossProv, trasher)

		dir := t.TempDir()
		okSrc := filepath.Join(dir, "ok.txt")
		require.NoError(t, os.WriteFile(okSrc, []byte("ok"), 0o644))
		missingSrc := filepath.Join(dir, "does-not-exist.txt")

		dstOK := filepath.Join(rootA, "partial-ok.txt")
		dstMissing := filepath.Join(rootA, "partial-missing.txt")

		onProg, _ := collectProgress()
		res := svc.Run(context.Background(), "mv-partial", StartTransferRequest{
			Src: Source{Kind: SourceKindLocal},
			Dst: Source{Kind: SourceKindSSH, SessionID: "sess-a"},
			Items: []TransferItem{
				{SrcPath: okSrc, DstPath: sftpiotest.RemotePath(dstOK)},
				{SrcPath: missingSrc, DstPath: sftpiotest.RemotePath(dstMissing)},
			},
			MoveSource: true,
		}, onProg)
		require.NoError(t, res.Err)
		require.Len(t, res.Failed, 1)
		assert.Equal(t, missingSrc, res.Failed[0].SrcPath)
		assert.Equal(t, []string{okSrc}, trasher.trashed)
		got, err := os.ReadFile(filepath.Clean(dstOK))
		require.NoError(t, err)
		assert.Equal(t, "ok", string(got))
	})

	t.Run("ssh_and_oss_move_delete_source_on_success_preserve_on_failure", func(t *testing.T) {
		// SSH 目录剪切到本机
		srcSSHDir := filepath.Join(rootA, "cut-dir")
		require.NoError(t, os.MkdirAll(srcSSHDir, 0o755))
		require.NoError(t, os.WriteFile(filepath.Join(srcSSHDir, "f.txt"), []byte("ssh-cut"), 0o644))
		dstLocalDir := filepath.Join(t.TempDir(), "cut-dir")

		svc := New(sftpProv, ossProv, &fakeTrasher{})
		onProg, _ := collectProgress()
		res := svc.Run(context.Background(), "mv-ssh-dir", StartTransferRequest{
			Src:        Source{Kind: SourceKindSSH, SessionID: "sess-a"},
			Dst:        Source{Kind: SourceKindLocal},
			Items:      []TransferItem{{SrcPath: sftpiotest.RemotePath(srcSSHDir), DstPath: dstLocalDir}},
			MoveSource: true,
		}, onProg)
		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		_, err := os.Stat(srcSSHDir)
		assert.True(t, os.IsNotExist(err), "SSH 源目录应在传输成功后被删除")

		// OSS 前缀剪切到本机
		ossProv.seed(2, "bk", "mvdir/1.txt", []byte("one"))
		ossProv.seed(2, "bk", "mvdir/sub/2.txt", []byte("two"))
		dstOSSDir := filepath.Join(t.TempDir(), "oss-mvdir")
		res = svc.Run(context.Background(), "mv-oss-dir", StartTransferRequest{
			Src:        Source{Kind: SourceKindOSS, AssetID: 2, Bucket: "bk"},
			Dst:        Source{Kind: SourceKindLocal},
			Items:      []TransferItem{{SrcPath: "mvdir/", DstPath: dstOSSDir}},
			MoveSource: true,
		}, onProg)
		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		_, ok1 := ossProv.getBytes(2, "bk", "mvdir/1.txt")
		_, ok2 := ossProv.getBytes(2, "bk", "mvdir/sub/2.txt")
		assert.False(t, ok1)
		assert.False(t, ok2)

		// 目标写失败时源保留
		ossProv.seed(2, "bk", "stay.txt", []byte("stay"))
		ossProv.putErr = errors.New("injected put failure")
		defer func() { ossProv.putErr = nil }()
		res = svc.Run(context.Background(), "mv-fail-keep", StartTransferRequest{
			Src:        Source{Kind: SourceKindOSS, AssetID: 2, Bucket: "bk"},
			Dst:        Source{Kind: SourceKindOSS, AssetID: 2, Bucket: "bk2"},
			Items:      []TransferItem{{SrcPath: "stay.txt", DstPath: "stay.txt"}},
			MoveSource: true,
		}, onProg)
		require.NoError(t, res.Err)
		require.Len(t, res.Failed, 1)
		_, stillThere := ossProv.getBytes(2, "bk", "stay.txt")
		assert.True(t, stillThere, "传输失败的项不得删除源")
	})
}

func TestOSSPrefixRejectsPathTraversalKeys(t *testing.T) {
	ossProv := newFakeOSSProvider()
	ossProv.seed(2, "bk", "logs/../escape.txt", []byte("pwned"))
	ossProv.seed(2, "bk", `logs/..\win-escape.txt`, []byte("pwned-win"))

	parentDir := t.TempDir()
	dstDir := filepath.Join(parentDir, "logs")
	svc := New(nil, ossProv, &fakeTrasher{})
	onProg, _ := collectProgress()

	res := svc.Run(context.Background(), "oss-traversal", StartTransferRequest{
		Src:   Source{Kind: SourceKindOSS, AssetID: 2, Bucket: "bk"},
		Dst:   Source{Kind: SourceKindLocal},
		Items: []TransferItem{{SrcPath: "logs/", DstPath: dstDir}},
	}, onProg)

	require.NoError(t, res.Err)
	require.Len(t, res.Failed, 1, "包含路径穿越的对象键必须拒绝展开")
	_, err := os.Stat(filepath.Join(parentDir, "escape.txt"))
	assert.True(t, os.IsNotExist(err), "不得在目标目录外写入 escape.txt")
	_, err = os.Stat(filepath.Join(parentDir, "win-escape.txt"))
	assert.True(t, os.IsNotExist(err), "不得在目标目录外写入 win-escape.txt")
}

func TestMoveSourcePreservesSkippedSymlinksAndNonEmptyDirs(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privileges on Windows")
	}

	sftpProv := newFakeSFTPProvider()
	rootA := sftpProv.addSession(t, "sess-a")
	ossProv := newFakeOSSProvider()

	t.Run("ssh_move_dir_with_symlink_preserves_symlink_and_prunes_empty_subdir", func(t *testing.T) {
		srcDir := filepath.Join(rootA, "remote-dir")
		require.NoError(t, os.MkdirAll(filepath.Join(srcDir, "deep"), 0o755))
		require.NoError(t, os.MkdirAll(filepath.Join(srcDir, "keep-sub"), 0o755))
		require.NoError(t, os.WriteFile(filepath.Join(srcDir, "deep", "x.txt"), []byte("deep-content"), 0o644))
		require.NoError(t, os.WriteFile(filepath.Join(srcDir, "keep-sub", "ok.txt"), []byte("ok-content"), 0o644))
		require.NoError(t, os.Symlink("/etc/passwd", filepath.Join(srcDir, "lnk")))
		require.NoError(t, os.Symlink("/etc/passwd", filepath.Join(srcDir, "keep-sub", "sub-lnk")))

		dstDir := filepath.Join(t.TempDir(), "remote-dir")
		svc := New(sftpProv, ossProv, &fakeTrasher{})
		onProg, _ := collectProgress()
		res := svc.Run(context.Background(), "mv-ssh-sym", StartTransferRequest{
			Src:        Source{Kind: SourceKindSSH, SessionID: "sess-a"},
			Dst:        Source{Kind: SourceKindLocal},
			Items:      []TransferItem{{SrcPath: sftpiotest.RemotePath(srcDir), DstPath: dstDir}},
			MoveSource: true,
		}, onProg)

		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		require.Len(t, res.Skipped, 2)

		// 目标侧收到真实文件，不含符号链接
		gotX, err := os.ReadFile(filepath.Clean(filepath.Join(dstDir, "deep", "x.txt")))
		require.NoError(t, err)
		assert.Equal(t, "deep-content", string(gotX))
		gotOK, err := os.ReadFile(filepath.Clean(filepath.Join(dstDir, "keep-sub", "ok.txt")))
		require.NoError(t, err)
		assert.Equal(t, "ok-content", string(gotOK))
		_, err = os.Lstat(filepath.Join(dstDir, "lnk"))
		assert.True(t, os.IsNotExist(err))

		// 源侧：已传文件与因此变空的子目录被删；被跳过的符号链接及非空父目录保留
		_, err = os.Lstat(filepath.Join(srcDir, "deep", "x.txt"))
		assert.True(t, os.IsNotExist(err), "已传文件 deep/x.txt 应被删除")
		_, err = os.Lstat(filepath.Join(srcDir, "deep"))
		assert.True(t, os.IsNotExist(err), "变空的子目录 deep 应被删除")

		_, err = os.Lstat(filepath.Join(srcDir, "keep-sub", "ok.txt"))
		assert.True(t, os.IsNotExist(err), "已传文件 keep-sub/ok.txt 应被删除")
		_, err = os.Lstat(filepath.Join(srcDir, "keep-sub", "sub-lnk"))
		require.NoError(t, err, "被跳过的符号链接 keep-sub/sub-lnk 必须保留")
		_, err = os.Lstat(filepath.Join(srcDir, "keep-sub"))
		require.NoError(t, err, "含跳过符号链接的目录 keep-sub 必须保留")

		_, err = os.Lstat(filepath.Join(srcDir, "lnk"))
		require.NoError(t, err, "被跳过的符号链接 lnk 必须保留")
		_, err = os.Lstat(srcDir)
		require.NoError(t, err, "非空的源目录 remote-dir 必须保留")
	})

	t.Run("local_move_dir_with_symlink_uses_trash_and_preserves_symlink", func(t *testing.T) {
		srcDir := filepath.Join(t.TempDir(), "local-dir")
		require.NoError(t, os.MkdirAll(filepath.Join(srcDir, "deep"), 0o755))
		deepFile := filepath.Join(srcDir, "deep", "x.txt")
		require.NoError(t, os.WriteFile(deepFile, []byte("local-deep"), 0o644))
		symPath := filepath.Join(srcDir, "lnk")
		require.NoError(t, os.Symlink("/etc/passwd", symPath))

		dstDir := filepath.Join(rootA, "local-dir-dst")
		trasher := &fakeTrasher{}
		svc := New(sftpProv, ossProv, trasher)
		onProg, _ := collectProgress()
		res := svc.Run(context.Background(), "mv-local-sym", StartTransferRequest{
			Src:        Source{Kind: SourceKindLocal},
			Dst:        Source{Kind: SourceKindSSH, SessionID: "sess-a"},
			Items:      []TransferItem{{SrcPath: srcDir, DstPath: sftpiotest.RemotePath(dstDir)}},
			MoveSource: true,
		}, onProg)

		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		assert.Equal(t, []string{symPath}, res.Skipped)

		assert.Contains(t, trasher.trashed, deepFile, "已传文件应走废纸篓删除")
		assert.Contains(t, trasher.trashed, filepath.Join(srcDir, "deep"), "变空的子目录应走废纸篓删除")
		assert.NotContains(t, trasher.trashed, srcDir, "含跳过符号链接的源目录不得移入废纸篓")
		assert.NotContains(t, trasher.trashed, symPath, "跳过的符号链接不得移入废纸篓")

		_, err := os.Lstat(symPath)
		require.NoError(t, err, "本机源的符号链接必须保留")
		_, err = os.Lstat(srcDir)
		require.NoError(t, err, "本机源的非空目录必须保留")
		_, err = os.Lstat(filepath.Join(srcDir, "deep"))
		assert.True(t, os.IsNotExist(err), "本机源变空的子目录应已删除")
	})

	t.Run("dir_with_only_symlink_is_preserved", func(t *testing.T) {
		srcDir := filepath.Join(rootA, "only-sym-dir")
		require.NoError(t, os.MkdirAll(srcDir, 0o755))
		require.NoError(t, os.Symlink("/etc/passwd", filepath.Join(srcDir, "lnk")))

		dstDir := filepath.Join(t.TempDir(), "only-sym-dst")
		svc := New(sftpProv, ossProv, &fakeTrasher{})
		onProg, _ := collectProgress()
		res := svc.Run(context.Background(), "mv-only-sym", StartTransferRequest{
			Src:        Source{Kind: SourceKindSSH, SessionID: "sess-a"},
			Dst:        Source{Kind: SourceKindLocal},
			Items:      []TransferItem{{SrcPath: sftpiotest.RemotePath(srcDir), DstPath: dstDir}},
			MoveSource: true,
		}, onProg)

		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		require.Len(t, res.Skipped, 1)
		_, err := os.Lstat(filepath.Join(srcDir, "lnk"))
		require.NoError(t, err, "仅含符号链接的目录中符号链接必须保留")
		_, err = os.Lstat(srcDir)
		require.NoError(t, err, "仅含符号链接的源目录必须保留")
	})
}

func TestStalePartFilesCleanedOnSuccessfulWrite(t *testing.T) {
	sftpProv := newFakeSFTPProvider()
	rootA := sftpProv.addSession(t, "sess-a")
	ossProv := newFakeOSSProvider()
	svc := New(sftpProv, ossProv, &fakeTrasher{})

	t.Run("ssh_write_cleans_same_target_stale_parts_only", func(t *testing.T) {
		targetDir := filepath.Join(rootA, "uploads")
		require.NoError(t, os.MkdirAll(targetDir, 0o755))
		stale1 := filepath.Join(targetDir, ".huge.bin.opskat-part-1700000000000000001")
		stale2 := filepath.Join(targetDir, ".huge.bin.opskat-part-1700000000000000002")
		otherPart := filepath.Join(targetDir, ".other.bin.opskat-part-1700000000000000003")
		nonNumeric := filepath.Join(targetDir, ".huge.bin.opskat-part-manual")
		sibling := filepath.Join(targetDir, "keep.txt")
		for _, p := range []string{stale1, stale2, otherPart, nonNumeric, sibling} {
			require.NoError(t, os.WriteFile(p, []byte("residue"), 0o644))
		}

		srcFile := filepath.Join(t.TempDir(), "huge.bin")
		require.NoError(t, os.WriteFile(srcFile, []byte("fresh-payload"), 0o644))
		dstFile := filepath.Join(targetDir, "huge.bin")

		onProg, _ := collectProgress()
		res := svc.Run(context.Background(), "stale-ssh", StartTransferRequest{
			Src:   Source{Kind: SourceKindLocal},
			Dst:   Source{Kind: SourceKindSSH, SessionID: "sess-a"},
			Items: []TransferItem{{SrcPath: srcFile, DstPath: sftpiotest.RemotePath(dstFile)}},
		}, onProg)

		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		got, err := os.ReadFile(filepath.Clean(dstFile))
		require.NoError(t, err)
		assert.Equal(t, "fresh-payload", string(got))

		_, err = os.Stat(stale1)
		assert.True(t, os.IsNotExist(err), "同目标名的旧 part 1 应被清理")
		_, err = os.Stat(stale2)
		assert.True(t, os.IsNotExist(err), "同目标名的旧 part 2 应被清理")
		_, err = os.Stat(otherPart)
		require.NoError(t, err, "其它目标名的 part 不得被误删")
		_, err = os.Stat(nonNumeric)
		require.NoError(t, err, "非 unixnano 后缀的隐藏文件不得被误删")
		_, err = os.Stat(sibling)
		require.NoError(t, err, "同目录普通文件不得被误删")
	})

	t.Run("local_write_cleans_same_target_stale_parts_only", func(t *testing.T) {
		targetDir := t.TempDir()
		stale1 := filepath.Join(targetDir, ".huge.bin.opskat-part-1700000000000000001")
		otherPart := filepath.Join(targetDir, ".other.bin.opskat-part-1700000000000000003")
		sibling := filepath.Join(targetDir, "keep.txt")
		for _, p := range []string{stale1, otherPart, sibling} {
			require.NoError(t, os.WriteFile(p, []byte("residue"), 0o644))
		}

		srcFile := filepath.Join(rootA, "huge-src.bin")
		require.NoError(t, os.WriteFile(srcFile, []byte("local-fresh"), 0o644))
		dstFile := filepath.Join(targetDir, "huge.bin")

		onProg, _ := collectProgress()
		res := svc.Run(context.Background(), "stale-local", StartTransferRequest{
			Src:   Source{Kind: SourceKindSSH, SessionID: "sess-a"},
			Dst:   Source{Kind: SourceKindLocal},
			Items: []TransferItem{{SrcPath: sftpiotest.RemotePath(srcFile), DstPath: dstFile}},
		}, onProg)

		require.NoError(t, res.Err)
		require.Empty(t, res.Failed)
		got, err := os.ReadFile(filepath.Clean(dstFile))
		require.NoError(t, err)
		assert.Equal(t, "local-fresh", string(got))

		_, err = os.Stat(stale1)
		assert.True(t, os.IsNotExist(err), "本机同目标名的旧 part 应被清理")
		_, err = os.Stat(otherPart)
		require.NoError(t, err, "本机其它目标名的 part 不得被误删")
		_, err = os.Stat(sibling)
		require.NoError(t, err, "本机同目录普通文件不得被误删")
	})
}

func TestRunResultReportsFinalByteAndFileTotals(t *testing.T) {
	sftpProv := newFakeSFTPProvider()
	rootA := sftpProv.addSession(t, "sess-a")
	ossProv := newFakeOSSProvider()
	svc := New(sftpProv, ossProv, &fakeTrasher{})

	srcDir := filepath.Join(t.TempDir(), "website")
	require.NoError(t, os.MkdirAll(srcDir, 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(srcDir, "index.html"), bytes.Repeat([]byte("a"), 128), 0o644))
	bigFile := filepath.Join(t.TempDir(), "big.bin")
	require.NoError(t, os.WriteFile(bigFile, bytes.Repeat([]byte("b"), 4096), 0o644))

	onProg, _ := collectProgress()
	res := svc.Run(context.Background(), "totals-1", StartTransferRequest{
		Src: Source{Kind: SourceKindLocal},
		Dst: Source{Kind: SourceKindSSH, SessionID: "sess-a"},
		Items: []TransferItem{
			{SrcPath: srcDir, DstPath: sftpiotest.RemotePath(filepath.Join(rootA, "website"))},
			{SrcPath: bigFile, DstPath: sftpiotest.RemotePath(filepath.Join(rootA, "big.bin"))},
		},
	}, onProg)

	require.NoError(t, res.Err)
	require.Empty(t, res.Failed)
	assert.Equal(t, 2, res.FilesTotal)
	assert.Equal(t, 2, res.FilesCompleted)
	assert.EqualValues(t, 128+4096, res.BytesTotal)
	assert.EqualValues(t, 128+4096, res.BytesDone)
}

func TestOSSMoveSourceDoesNotDeleteConcurrentlyAddedUntransferredObject(t *testing.T) {
	ossProv := newFakeOSSProvider()
	ossProv.seed(2, "bk", "dir/existing.txt", []byte("old"))
	svc := New(newFakeSFTPProvider(), ossProv, &fakeTrasher{})

	// 模拟在 Expand 之后、DeleteSource 之前有新对象写入 dir/
	ep, err := newOSSEndpoint(svc, Source{Kind: SourceKindOSS, AssetID: 2, Bucket: "bk"})
	require.NoError(t, err)
	exp, err := ep.Expand(context.Background(), "dir/")
	require.NoError(t, err)
	require.Len(t, exp.entries, 1)

	ossProv.seed(2, "bk", "dir/concurrent-new.txt", []byte("new-untransferred"))
	require.NoError(t, ep.DeleteSource(context.Background(), "dir/", exp))

	_, existingStill := ossProv.getBytes(2, "bk", "dir/existing.txt")
	assert.False(t, existingStill, "已传输的旧对象应被删除")
	_, concurrentStill := ossProv.getBytes(2, "bk", "dir/concurrent-new.txt")
	assert.True(t, concurrentStill, "Expand 后并发新增的未传输对象不得被误删")
}
