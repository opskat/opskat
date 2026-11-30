package import_svc

// 以下函数为 Stage 1 期间保留的向后兼容薄包装，全部委托给统一单槽会话 defaultSessionStore。

func NewWindTermImportSession(data []byte) (string, error) {
	return defaultSessionStore.Put(SourceIDWindTerm, []SourceFile{{
		Name:    "user.sessions",
		Content: data,
	}})
}

func WindTermImportSessionData(id string) ([]byte, bool) {
	sess, ok := defaultSessionStore.Get(id)
	if !ok || sess.SourceID != SourceIDWindTerm || len(sess.Files) == 0 {
		return nil, false
	}
	return sess.Files[0].Content, true
}

func DeleteWindTermImportSession(id string) {
	CancelSession(id)
}
