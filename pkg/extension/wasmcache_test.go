package extension

import (
	"github.com/tetratelabs/wazero"
	"go.uber.org/zap"

	"github.com/opskat/opskat/pkg/extension/internal/testwasmcache"
)

// testWasmCache opens the compilation cache extension tests share (see
// testwasmcache): a fresh cache object per caller, over the one directory, so one
// manager closing it cannot pull it out from under another. A nil return (the
// directory is unusable) means the caller keeps whatever cache it had.
func testWasmCache() wazero.CompilationCache {
	dir := testwasmcache.Dir()
	if dir == "" {
		return nil
	}
	cache, err := wazero.NewCompilationCacheWithDir(dir)
	if err != nil {
		return nil
	}
	return cache
}

// newTestManager is NewManager with the shared test compilation cache instead of
// one under dir (NewManager puts it under <extensions dir>/.cache, and every
// test's extensions dir is a fresh t.TempDir(), so each test would compile the
// fixture again). The manager owns the cache object, so Shutdown closes it
// exactly as it would its own.
func newTestManager(dir string, newHost func(extName string) HostProvider, contributions *ContributionRegistry, logger *zap.Logger) *Manager {
	mgr := NewManager(dir, newHost, contributions, logger)
	if cache := testWasmCache(); cache != nil {
		mgr.wasmCache = cache
	}
	return mgr
}
