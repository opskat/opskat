package xfer_svc

import (
	"context"
	"fmt"
	"io"
	"path/filepath"
	"strings"

	"github.com/pkg/sftp"

	"github.com/opskat/opskat/internal/ai/helper"
	"github.com/opskat/opskat/internal/pkg/transfer"
	"github.com/opskat/opskat/internal/service/oss_svc"
)

type ossEndpoint struct {
	provider OSSProvider
	assetID  int64
	bucket   string
}

func newOSSEndpoint(s *Service, src Source) (endpoint, error) {
	return &ossEndpoint{
		provider: s.oss,
		assetID:  src.AssetID,
		bucket:   src.Bucket,
	}, nil
}

func normalizeOSSKey(p string) string {
	return strings.TrimPrefix(p, "/")
}

func validateOSSRelPath(key, rel string) error {
	if rel == "" || strings.Contains(rel, `\`) {
		return fmt.Errorf("对象键 %q 无法映射为目标目录内的安全路径", key)
	}
	clean := filepath.FromSlash(rel)
	if !filepath.IsLocal(clean) || filepath.Clean(clean) != clean {
		return fmt.Errorf("对象键 %q 无法映射为目标目录内的安全路径", key)
	}
	return nil
}

func (e *ossEndpoint) listPage() oss_svc.ListPageFunc {
	return func(ctx context.Context, prefix, token string) (*oss_svc.ListObjectsResult, error) {
		return e.provider.ListObjects(ctx, &oss_svc.ListObjectsRequest{
			AssetID:           e.assetID,
			Bucket:            e.bucket,
			Prefix:            prefix,
			ContinuationToken: token,
		})
	}
}

func (e *ossEndpoint) Expand(ctx context.Context, srcPath string) (expandedItem, error) {
	key := normalizeOSSKey(srcPath)
	if key == "" || strings.HasSuffix(key, "/") {
		var entries []helper.Entry
		err := oss_svc.WalkObjects(ctx, e.listPage(), key, func(item oss_svc.ObjectItem) error {
			if item.IsPrefix {
				return nil
			}
			relPath := strings.TrimPrefix(item.Key, key)
			if err := validateOSSRelPath(item.Key, relPath); err != nil {
				return err
			}
			entries = append(entries, helper.Entry{
				Path:    item.Key,
				RelPath: relPath,
				Size:    item.Size,
			})
			return nil
		})
		if err != nil {
			return expandedItem{}, err
		}
		return expandedItem{entries: entries, isDir: true}, nil
	}

	item, err := e.provider.StatObject(ctx, &oss_svc.ObjectRequest{
		AssetID: e.assetID,
		Bucket:  e.bucket,
		Key:     key,
	})
	if err != nil {
		return expandedItem{}, err
	}
	return expandedItem{
		entries: []helper.Entry{{Path: key, RelPath: "", Size: item.Size}},
	}, nil
}

func (e *ossEndpoint) OpenRead(ctx context.Context, srcPath string) (io.ReadCloser, int64, error) {
	return e.provider.GetObject(ctx, e.assetID, e.bucket, normalizeOSSKey(srcPath))
}

func (e *ossEndpoint) Write(
	ctx context.Context, dstPath string, r io.Reader, size int64, file *transfer.TrackedFile,
) error {
	key := normalizeOSSKey(dstPath)

	// SFTP -> OSS：经 pipe 用 *sftp.File.WriteTo 并发读驱动流式上传，避免退化为 32KB 串行往返，且不落盘。
	if srcFile, ok := r.(*sftp.File); ok {
		pr, pw := io.Pipe()
		readDone := make(chan error, 1)
		go func() {
			_, err := srcFile.WriteTo(pw)
			_ = pw.CloseWithError(err)
			readDone <- err
		}()
		putErr := e.provider.PutObject(ctx, e.assetID, e.bucket, key, file.Reader(ctx, pr), size, "")
		_ = pr.CloseWithError(putErr)
		readErr := <-readDone
		if putErr != nil {
			return putErr
		}
		return readErr
	}

	// 本机文件支持随机读时保留 ReaderAt，以便对象存储客户端并行分片上传。
	if ra, ok := r.(transfer.ReaderAtSource); ok {
		return e.provider.PutObject(ctx, e.assetID, e.bucket, key, file.ReaderAt(ctx, ra), size, "")
	}
	return e.provider.PutObject(ctx, e.assetID, e.bucket, key, file.Reader(ctx, r), size, "")
}

func (e *ossEndpoint) EnsureDir(_ context.Context, _ string) error {
	// 对象存储没有真实目录实体，空前缀无需落盘对象。
	return nil
}

func (e *ossEndpoint) JoinPath(dstBase, relPath string) string {
	base := normalizeOSSKey(dstBase)
	if relPath == "" {
		return base
	}
	rel := strings.TrimPrefix(relPath, "/")
	if base == "" {
		return rel
	}
	return strings.TrimSuffix(base, "/") + "/" + rel
}

func (e *ossEndpoint) DeleteSource(ctx context.Context, srcPath string, exp expandedItem) error {
	key := normalizeOSSKey(srcPath)
	if !exp.isDir {
		return e.provider.RemoveObject(ctx, &oss_svc.ObjectRequest{
			AssetID: e.assetID,
			Bucket:  e.bucket,
			Key:     key,
		})
	}

	// 仅删除本次 Expand 展开并已传输的对象键（以及空目录占位键），避免误删传输期间并发新增的未传输对象。
	keys := make([]string, 0, len(exp.entries)+1)
	seen := make(map[string]struct{}, len(exp.entries)+1)
	for _, entry := range exp.entries {
		if _, ok := seen[entry.Path]; ok {
			continue
		}
		seen[entry.Path] = struct{}{}
		keys = append(keys, entry.Path)
	}
	if key != "" {
		if _, ok := seen[key]; !ok {
			keys = append(keys, key)
		}
	}
	if len(keys) == 0 {
		return nil
	}
	return e.provider.RemoveObjects(ctx, &oss_svc.RemoveObjectsRequest{
		AssetID: e.assetID,
		Bucket:  e.bucket,
		Keys:    keys,
	})
}
