package sftp_svc

import (
	"context"
	"errors"
	"sync"

	"github.com/cago-frame/cago/pkg/logger"
	"go.uber.org/zap"

	"github.com/opskat/opskat/internal/pkg/transfer"
)

// treeTask 是目录树递归操作里的一步（列一个目录、删一个文件、复制一个文件……）。
// 列目录的任务通过 spawn 把子项各自作为新任务排队。
type treeTask func(ctx context.Context, spawn func(treeTask)) error

// runTreeTasks 用最多 transfer.Workers 个 worker 执行 root 及其派生出的全部任务。
//
// 与 transfer.Dispatch 不同，这里的条目清单事先未知：列目录与处理条目交错进行，
// 每一层的 ReadDir 往返也能与其他条目重叠，不必先串行扫完整棵树。任务按后进先出取出，
// 遍历接近深度优先，排队的条目不会随树的宽度无限堆积。
//
// 快速失败：第一个失败的任务取消其余任务，排队中的不再开始，它的错误作为返回值；ctx 取消时
// 同样停止派发并返回 ctx 的错误。返回前等待全部 worker 退出，之后不会再有远端操作。
func runTreeTasks(ctx context.Context, root treeTask) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	var (
		mu      sync.Mutex
		cond    = sync.NewCond(&mu)
		queue   = []treeTask{root}
		pending = 1 // 已排队或正在执行的任务数，归零即全部完成
		first   error
	)
	stopWaiting := context.AfterFunc(ctx, func() {
		mu.Lock()
		defer mu.Unlock()
		cond.Broadcast()
	})
	defer stopWaiting()

	spawn := func(t treeTask) {
		mu.Lock()
		defer mu.Unlock()
		queue = append(queue, t)
		pending++
		cond.Signal()
	}
	next := func() treeTask {
		mu.Lock()
		defer mu.Unlock()
		for len(queue) == 0 && pending > 0 && ctx.Err() == nil {
			cond.Wait()
		}
		if pending == 0 || ctx.Err() != nil {
			return nil
		}
		t := queue[len(queue)-1]
		queue = queue[:len(queue)-1]
		return t
	}
	done := func(err error) {
		mu.Lock()
		defer mu.Unlock()
		pending--
		if err != nil && first == nil {
			first = err
			cancel()
		} else if err != nil && !errors.Is(err, context.Canceled) {
			logger.Ctx(ctx).Warn("sftp tree task failed after first error", zap.Error(err))
		}
		if pending == 0 {
			cond.Broadcast()
		}
	}

	var wg sync.WaitGroup
	for range transfer.Workers {
		wg.Go(func() {
			for t := next(); t != nil; t = next() {
				done(t(ctx, spawn))
			}
		})
	}
	wg.Wait()

	if first != nil {
		return first
	}
	return ctx.Err()
}
