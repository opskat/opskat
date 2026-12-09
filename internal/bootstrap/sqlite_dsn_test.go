package bootstrap

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// 桌面端与 opsctl 两个进程共用 opskat.db：一方读（审计页、资产列表）的同时，另一方的写入不能
// 等到读完才提交 —— 回滚日志模式下读事务持有 SHARED 锁，写方提交要拿 EXCLUSIVE，只能在
// busy_timeout 里干等。
func TestSQLiteDSNWriterNotBlockedByOpenReader(t *testing.T) {
	path := filepath.Join(t.TempDir(), "opskat.db")
	writer := openSQLite(t, SQLiteDSN(path))
	require.NoError(t, writer.Exec("CREATE TABLE t (v INTEGER)").Error)
	require.NoError(t, writer.Exec("INSERT INTO t (v) VALUES (1)").Error)

	reader := openSQLite(t, SQLiteDSN(path))
	readTx, err := reader.DB()
	require.NoError(t, err)
	// _txlock=immediate 只作用于写事务；这里用一个普通连接上的 BEGIN DEFERRED + SELECT 拿住读快照。
	conn, err := readTx.Conn(context.Background())
	require.NoError(t, err)
	t.Cleanup(func() { _ = conn.Close() })
	_, err = conn.ExecContext(context.Background(), "BEGIN DEFERRED")
	require.NoError(t, err)
	var n int
	require.NoError(t, conn.QueryRowContext(context.Background(), "SELECT COUNT(*) FROM t").Scan(&n))
	t.Cleanup(func() { _, _ = conn.ExecContext(context.Background(), "ROLLBACK") })

	start := time.Now()
	require.NoError(t, writer.Exec("INSERT INTO t (v) VALUES (2)").Error)
	require.Less(t, time.Since(start), 2*time.Second, "writer waited for the open reader")
}

// WAL 文件在长期有读者时无法在检查点后归零，需要上限，否则会一直占着磁盘。
func TestSQLiteDSNBoundsWALFile(t *testing.T) {
	gdb := openSQLite(t, SQLiteDSN(filepath.Join(t.TempDir(), "opskat.db")))
	var mode string
	require.NoError(t, gdb.Raw("PRAGMA journal_mode").Scan(&mode).Error)
	require.Equal(t, "wal", mode)
	var limit int64
	require.NoError(t, gdb.Raw("PRAGMA journal_size_limit").Scan(&limit).Error)
	require.Positive(t, limit)
}
