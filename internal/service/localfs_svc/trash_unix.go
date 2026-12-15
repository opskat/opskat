//go:build !windows && !darwin

package localfs_svc

func trashPath(path string) (string, error) {
	return trashFreedesktop(path)
}
