package localfs_svc

// TrashItemResult 表示单个路径移入系统废纸篓/回收站的结果。
type TrashItemResult struct {
	Path  string `json:"path"`
	Error string `json:"error,omitempty"`
}

// Trash 将一组路径逐项移入系统废纸篓/回收站；任一项失败仅记录该项错误，不中断其它项，且绝不回退为永久删除。
func (s *Service) Trash(paths []string) []TrashItemResult {
	results := make([]TrashItemResult, 0, len(paths))
	for _, p := range paths {
		res := TrashItemResult{Path: p}
		if _, err := trashPath(p); err != nil {
			res.Error = err.Error()
		}
		results = append(results, res)
	}
	return results
}
