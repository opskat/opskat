package extension

import (
	"os"
	"sync"

	"github.com/tetratelabs/wazero"
	"go.uber.org/zap"
)

// sharedWasmCacheDir is one wasm compilation cache directory for the whole test
// binary. NewManager puts the cache under <extensions dir>/.cache, and every
// test's extensions dir is a fresh t.TempDir() — so without this each test
// compiles the fixture again, and each fixture is megabytes of WASM.
var sharedWasmCacheDir = sync.OnceValue(func() string {
	dir, err := os.MkdirTemp("", "opskat-wasm-cache-*")
	if err != nil {
		return ""
	}
	return dir
})

// testWasmCache opens the test binary's one compilation cache: a fresh cache
// object per caller, over the one directory, so one manager closing it cannot
// pull it out from under another. A nil return (the temp dir could not be
// created) means the caller keeps whatever cache it had.
func testWasmCache() wazero.CompilationCache {
	dir := sharedWasmCacheDir()
	if dir == "" {
		return nil
	}
	cache, err := wazero.NewCompilationCacheWithDir(dir)
	if err != nil {
		return nil
	}
	return cache
}

// newTestManager is NewManager with the test binary's shared compilation cache
// instead of one under dir (see sharedWasmCacheDir). The manager owns the cache
// object, so Shutdown closes it exactly as it would its own.
func newTestManager(dir string, newHost func(extName string) HostProvider, contributions *ContributionRegistry, logger *zap.Logger) *Manager {
	mgr := NewManager(dir, newHost, contributions, logger)
	if cache := testWasmCache(); cache != nil {
		mgr.wasmCache = cache
	}
	return mgr
}
