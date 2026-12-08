// Package testwasmcache locates the wasm compilation cache that extension tests share.
//
// Compiling a fixture extension costs seconds, so tests keep compiled modules in one
// directory that every test binary — and every later `go test` run — reuses. It is a fixed
// per-user directory rather than a fresh os.MkdirTemp per test binary: a temp dir per binary
// is never removed (nothing runs when the binary exits), so each run leaked one ~100 MB
// directory per package that loads a fixture.
//
// Sharing one directory across concurrent test binaries is safe: wazero writes each entry to
// a temp file and renames it into place, keeps entries under a per-version subdirectory, and
// rejects entries written by another wazero version. The directory lives under the user's
// cache dir (like Go's build cache), not the shared /tmp, so another local user cannot plant
// compiled code in it.
package testwasmcache

import (
	"os"
	"path/filepath"
	"sync"
)

// Dir returns the shared cache directory, creating it on first use. It returns "" when the
// directory cannot be used; callers then compile without the shared cache.
var Dir = sync.OnceValue(func() string {
	base, err := os.UserCacheDir()
	if err != nil {
		return ""
	}
	dir := filepath.Join(base, "opskat-test", "wasm-cache")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return ""
	}
	return dir
})
