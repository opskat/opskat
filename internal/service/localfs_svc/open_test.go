package localfs_svc

import (
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestBuildOpenAndRevealCommands(t *testing.T) {
	t.Run("darwin", func(t *testing.T) {
		name, args := buildOpenCommand("darwin", "/Users/a/doc.pdf")
		assert.Equal(t, "open", name)
		assert.Equal(t, []string{"/Users/a/doc.pdf"}, args)

		name, args = buildRevealCommand("darwin", "/Users/a/doc.pdf")
		assert.Equal(t, "open", name)
		assert.Equal(t, []string{"-R", "/Users/a/doc.pdf"}, args)
	})

	t.Run("windows", func(t *testing.T) {
		name, args := buildOpenCommand("windows", `C:\Users\a\doc.pdf`)
		assert.Equal(t, "rundll32", name)
		assert.Equal(t, []string{"url.dll,FileProtocolHandler", `C:\Users\a\doc.pdf`}, args)

		name, args = buildRevealCommand("windows", `C:/Users/a/doc.pdf`)
		assert.Equal(t, "explorer", name)
		assert.Equal(t, []string{`/select,C:\Users\a\doc.pdf`}, args)
	})

	t.Run("linux", func(t *testing.T) {
		name, args := buildOpenCommand("linux", "/home/a/doc.pdf")
		assert.Equal(t, "xdg-open", name)
		assert.Equal(t, []string{"/home/a/doc.pdf"}, args)

		name, args = buildRevealCommand("linux", "/home/a/doc.pdf")
		assert.Equal(t, "xdg-open", name)
		assert.Equal(t, []string{"/home/a"}, args)
	})
}

func TestOpenDefaultAndRevealRejectMissingPath(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "no-such-file.txt")
	svc := New()
	require.Error(t, svc.OpenDefault(missing))
	require.Error(t, svc.Reveal(missing))
}
