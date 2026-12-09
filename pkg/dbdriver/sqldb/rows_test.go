package sqldb

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"testing"

	"github.com/DATA-DOG/go-sqlmock"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/opskat/opskat/internal/dbdriver/dbdrivertest"
	"github.com/opskat/opskat/pkg/dbdriver"
)

// rowsDialect 在测试方言之上写行语句：ntext 列加 N 前缀，UPDATE 以 ONE ROW 收尾，好与任何
// 真实方言区分。
type rowsDialect struct{ tablesDialect }

func (rowsDialect) Literals(context.Context, *sql.Conn) (Literals, error) {
	return Literals{UnicodeText: func(columnType string) bool { return columnType == "ntext" }}, nil
}

// TableRef 给空库名时不带库的限定（Tables.TableRef 的约定）。
func (rowsDialect) TableRef(database, table string) string {
	if database == "" {
		return angle(table)
	}
	return angle(database) + "." + angle(table)
}

func (rowsDialect) UpdateRowSQL(tableRef, set, where string) string {
	return "UPDATE " + tableRef + " SET " + set + " WHERE " + where + " ONE ROW;"
}

func newRowsSession(t *testing.T) (*Session, sqlmock.Sqlmock) {
	t.Helper()
	db, mock, err := sqlmock.New(sqlmock.QueryMatcherOption(sqlmock.QueryMatcherEqual))
	require.NoError(t, err)
	t.Cleanup(func() { _ = db.Close() })
	return NewSession(db, rowsDialect{}), mock
}

func expectColumnTypes(mock sqlmock.Sqlmock) {
	mock.ExpectQuery("COLUMNS").WillReturnRows(sqlmock.NewRows([]string{"column_name", "data_type"}).
		AddRow("id", "int").AddRow("name", "ntext").AddRow("memo", "text"))
}

// 每行一条 INSERT：列名按方言加引号，值按列的类型写成字面量，行里缺的列是 NULL。
func TestRowStatementsInsertsOneStatementPerRow(t *testing.T) {
	session, mock := newRowsSession(t)
	expectColumnTypes(mock)

	statements, err := dbdrivertest.RowStatements(context.Background(), session, "db", "t", dbdriver.RowStatementsRequest{
		Kind:    dbdriver.RowInsert,
		Columns: []string{"id", "name", "memo"},
		Rows: []map[string]any{
			{"id": float64(1), "name": "中文", "memo": nil},
			{"id": float64(2), "name": "O'Reilly"},
		},
	})
	require.NoError(t, err)
	assert.Equal(t, []string{
		"INSERT INTO <db>.<t> (<id>, <name>, <memo>) VALUES ('1', N'中文', NULL);",
		"INSERT INTO <db>.<t> (<id>, <name>, <memo>) VALUES ('2', N'O''Reilly', NULL);",
	}, statements)
	require.NoError(t, mock.ExpectationsWereMet())
}

// OmitDatabase 为真时表引用不带库名（转储文件导入别的库时不会写回源库），INSERT 与 UPDATE 都一样；
// 不设时仍带库名。
func TestRowStatementsOmitDatabaseDropsTheQualifier(t *testing.T) {
	session, mock := newRowsSession(t)
	expectColumnTypes(mock)
	rows := []map[string]any{{"id": float64(1), "memo": "x"}}

	statements, err := dbdrivertest.RowStatements(context.Background(), session, "db", "t", dbdriver.RowStatementsRequest{
		Kind: dbdriver.RowInsert, Columns: []string{"id", "memo"}, Rows: rows, OmitDatabase: true,
	})
	require.NoError(t, err)
	assert.Equal(t, []string{"INSERT INTO <t> (<id>, <memo>) VALUES ('1', 'x');"}, statements)

	expectColumnTypes(mock)
	statements, err = dbdrivertest.RowStatements(context.Background(), session, "db", "t", dbdriver.RowStatementsRequest{
		Kind: dbdriver.RowUpdate, Columns: []string{"memo"}, Rows: rows, PrimaryKeys: []string{"id"}, OmitDatabase: true,
	})
	require.NoError(t, err)
	assert.Equal(t, []string{"UPDATE <t> SET <memo> = 'x' WHERE <id> = '1' ONE ROW;"}, statements)

	expectColumnTypes(mock)
	statements, err = dbdrivertest.RowStatements(context.Background(), session, "db", "t", dbdriver.RowStatementsRequest{
		Kind: dbdriver.RowInsert, Columns: []string{"id"}, Rows: rows,
	})
	require.NoError(t, err)
	assert.Equal(t, []string{"INSERT INTO <db>.<t> (<id>) VALUES ('1');"}, statements)
}

// InsertModifier 写在 INSERT 的列与 VALUES 之间（PostgreSQL 往 GENERATED ALWAYS 身份列写值的
// OVERRIDING SYSTEM VALUE）；不设时没有。
func TestRowStatementsWritesTheInsertModifierBeforeValues(t *testing.T) {
	session, mock := newRowsSession(t)
	expectColumnTypes(mock)
	statements, err := dbdrivertest.RowStatements(context.Background(), session, "db", "t", dbdriver.RowStatementsRequest{
		Kind: dbdriver.RowInsert, Columns: []string{"id", "memo"}, Rows: []map[string]any{{"id": float64(1), "memo": "x"}},
		OmitDatabase: true, InsertModifier: "OVERRIDING SYSTEM VALUE",
	})
	require.NoError(t, err)
	assert.Equal(t, []string{"INSERT INTO <t> (<id>, <memo>) OVERRIDING SYSTEM VALUE VALUES ('1', 'x');"}, statements)
}

// UPDATE 按主键定位那一行（定位的值同样按列类型写），没有主键时按全部列定位，NULL 用 IS NULL；
// 只改一行的写法是方言的。
func TestRowStatementsUpdatesLocateTheRowByPrimaryKeyOrEveryColumn(t *testing.T) {
	session, mock := newRowsSession(t)
	expectColumnTypes(mock)
	statements, err := dbdrivertest.RowStatements(context.Background(), session, "db", "t", dbdriver.RowStatementsRequest{
		Kind:        dbdriver.RowUpdate,
		Columns:     []string{"memo"},
		Rows:        []map[string]any{{"id": float64(2), "name": "中文", "memo": "x"}},
		PrimaryKeys: []string{"id", "name"},
	})
	require.NoError(t, err)
	assert.Equal(t, []string{"UPDATE <db>.<t> SET <memo> = 'x' WHERE <id> = '2' AND <name> = N'中文' ONE ROW;"}, statements)

	expectColumnTypes(mock)
	statements, err = dbdrivertest.RowStatements(context.Background(), session, "db", "t", dbdriver.RowStatementsRequest{
		Kind:    dbdriver.RowUpdate,
		Columns: []string{"id", "memo"},
		Rows:    []map[string]any{{"id": float64(2), "memo": nil}},
	})
	require.NoError(t, err)
	assert.Equal(t, []string{"UPDATE <db>.<t> SET <id> = '2', <memo> = NULL WHERE <id> = '2' AND <memo> IS NULL ONE ROW;"}, statements)
	require.NoError(t, mock.ExpectationsWereMet())
}

// 备好的 writer 不再碰数据库：会话关了也照样生成（整表导出为 SQL 时读游标占着会话唯一的连接）；
// 没有行时给出空列表（序列化成 []，不是 null）。
func TestPreparedRowStatementsNeedNoDatabase(t *testing.T) {
	session, mock := newRowsSession(t)
	expectColumnTypes(mock)
	writer, err := session.PrepareRowStatements(context.Background(), "db", "t")
	require.NoError(t, err)
	mock.ExpectClose()
	require.NoError(t, session.Close())

	statements, err := writer.RowStatements(dbdriver.RowStatementsRequest{
		Kind: dbdriver.RowInsert, Columns: []string{"id", "name"}, Rows: []map[string]any{{"id": float64(1), "name": "中文"}},
	})
	require.NoError(t, err)
	assert.Equal(t, []string{"INSERT INTO <db>.<t> (<id>, <name>) VALUES ('1', N'中文');"}, statements)
	statements, err = writer.RowStatements(dbdriver.RowStatementsRequest{Kind: dbdriver.RowInsert, Columns: []string{"id"}})
	require.NoError(t, err)
	assert.NotNil(t, statements)
	assert.Empty(t, statements)
	require.NoError(t, mock.ExpectationsWereMet())
}

// 方言不写行语句时在碰数据库之前拒绝；查列失败时数据库的错误原样返回；请求的种类不认识、值写不成
// 字面量时生成报错。
func TestRowStatementsRefusalsAndErrors(t *testing.T) {
	ctx := context.Background()
	request := dbdriver.RowStatementsRequest{Kind: dbdriver.RowInsert, Columns: []string{"id"}, Rows: []map[string]any{{"id": 1}}}

	plain, plainMock := newTablesSession(t)
	_, err := plain.PrepareRowStatements(ctx, "db", "t")
	require.ErrorIs(t, err, dbdriver.ErrUnsupported)
	require.NoError(t, plainMock.ExpectationsWereMet())

	session, mock := newRowsSession(t)
	boom := errors.New("no such table")
	mock.ExpectQuery("COLUMNS").WillReturnError(boom)
	_, err = session.PrepareRowStatements(ctx, "db", "t")
	require.ErrorIs(t, err, boom)

	expectColumnTypes(mock)
	writer, err := session.PrepareRowStatements(ctx, "db", "t")
	require.NoError(t, err)
	_, err = writer.RowStatements(dbdriver.RowStatementsRequest{Kind: "upsert", Rows: request.Rows})
	require.ErrorContains(t, err, "upsert")
	_, err = writer.RowStatements(dbdriver.RowStatementsRequest{
		Kind: dbdriver.RowInsert, Columns: []string{"id"}, Rows: []map[string]any{{"id": []string{"x"}}},
	})
	require.ErrorContains(t, err, "unsupported value")
	require.NoError(t, mock.ExpectationsWereMet())
}

// 带 schema 分组的驱动只在第一个点处拆开 schema 与表名：名字里带点的表作为一个整体。
func TestSplitSchemaTableAtTheFirstDot(t *testing.T) {
	for table, want := range map[string][2]string{
		"events":           {"public", "events"},
		"reporting.events": {"reporting", "events"},
		"public.a.b":       {"public", "a.b"},
		"":                 {"public", ""},
	} {
		schema, name := SplitSchemaTable(table, "public")
		assert.Equal(t, want, [2]string{schema, name}, "table %q", table)
	}
}

func TestQuoteSchemaTable(t *testing.T) {
	for name, want := range map[string]string{
		"users":            "<users>",
		"reporting.events": "<reporting>.<events>",
		"public.a.b":       "<public>.<a.b>",
	} {
		assert.Equal(t, want, QuoteSchemaTable(name, angle), "name %q", name)
	}
}

// blockInsertDialect 对 memo 列有值的行写整条语句，其余行放弃，回落到默认 INSERT。
type blockInsertDialect struct {
	rowsDialect
	got *InsertRow
}

// 同一个方言类型既能是 RowEditor 又能是 InsertRowWriter（Oracle 扩展就是如此）：两个接口的方法不能重名。
var _ interface {
	RowEditor
	InsertRowWriter
} = blockInsertDialect{}

func (blockInsertDialect) InsertRowSQL(tableRef, columns, values string, _ bool) string {
	return "INSERT " + tableRef + " (" + columns + ") VALUES (" + values + ");"
}

func (blockInsertDialect) DeleteRowSQL(tableRef, where string) string {
	return "DELETE FROM " + tableRef + " WHERE " + where + ";"
}

func (blockInsertDialect) ExactRow(string, string) (string, bool) { return "", false }

// InsertRowKey 在备好 writer 的那条连接上查定位一行的列。
func (blockInsertDialect) InsertRowKey(ctx context.Context, conn *sql.Conn, database, table string) ([]string, error) {
	return QueryPrimaryKeys(ctx, conn, "column_name", "ROW KEY", database, table)
}

// expectRowKey 回答 blockInsertDialect 的定位列查询：键是 id。
func expectRowKey(mock sqlmock.Sqlmock) {
	mock.ExpectQuery("ROW KEY").WithArgs("db", "t").WillReturnRows(sqlmock.NewRows([]string{"column_name"}).AddRow("id"))
}

func (d blockInsertDialect) RowInsertStatement(row InsertRow) (string, bool, error) {
	if d.got != nil {
		*d.got = row
	}
	for _, column := range row.Columns {
		if column.Name == "memo" && column.Value != nil {
			if column.Value == "boom" {
				return "", false, errors.New("cannot write block")
			}
			literal, err := row.Literals.Literal(column.Value, column.Type)
			if err != nil {
				return "", false, err
			}
			return "BEGIN INTO " + row.TableRef + " " + row.Quote("memo") + "=" + literal + " [" + row.Modifier + "];\n/", true, nil
		}
	}
	return "", false, nil
}

// 实现了 InsertRowWriter 的方言可以为某一行写整条语句；它放弃的行仍是默认 INSERT，
// 表引用遵循 OmitDatabase，InsertModifier、列类型、字面量规则与备好 writer 时在连接上查出的定位列
// 一并交给它；UPDATE 不经过它。
func TestRowStatementsLetTheDialectWriteWholeInsertStatements(t *testing.T) {
	var got InsertRow
	db, mock, err := sqlmock.New(sqlmock.QueryMatcherOption(sqlmock.QueryMatcherEqual))
	require.NoError(t, err)
	t.Cleanup(func() { _ = db.Close() })
	session := NewSession(db, blockInsertDialect{got: &got})
	expectColumnTypes(mock)
	expectRowKey(mock)

	req := dbdriver.RowStatementsRequest{
		Kind: dbdriver.RowInsert, Columns: []string{"id", "memo"}, InsertModifier: "MOD",
		Rows: []map[string]any{{"id": float64(1), "memo": "x"}, {"id": float64(2)}},
	}
	statements, err := dbdrivertest.RowStatements(context.Background(), session, "db", "t", req)
	require.NoError(t, err)
	assert.Equal(t, []string{
		"BEGIN INTO <db>.<t> <memo>='x' [MOD];\n/",
		"INSERT INTO <db>.<t> (<id>, <memo>) MOD VALUES ('2', NULL);",
	}, statements)

	expectColumnTypes(mock)
	expectRowKey(mock)
	req.OmitDatabase = true
	statements, err = dbdrivertest.RowStatements(context.Background(), session, "db", "t", req)
	require.NoError(t, err)
	assert.Equal(t, "BEGIN INTO <t> <memo>='x' [MOD];\n/", statements[0])
	assert.Equal(t, []InsertColumn{{Name: "id", Type: "int", Value: float64(2)}, {Name: "memo", Type: "text"}}, got.Columns)
	assert.Equal(t, []string{"id"}, got.Key)

	expectColumnTypes(mock)
	expectRowKey(mock)
	req.Rows = []map[string]any{{"id": float64(3), "memo": "boom"}}
	_, err = dbdrivertest.RowStatements(context.Background(), session, "db", "t", req)
	assert.EqualError(t, err, "cannot write block")

	// 查定位列失败时备 writer 失败，数据库的错误原样返回。
	expectColumnTypes(mock)
	boom := errors.New("no dictionary")
	mock.ExpectQuery("ROW KEY").WillReturnError(boom)
	_, err = session.PrepareRowStatements(context.Background(), "db", "t")
	require.ErrorIs(t, err, boom)

	expectColumnTypes(mock)
	expectRowKey(mock)
	statements, err = dbdrivertest.RowStatements(context.Background(), session, "db", "t", dbdriver.RowStatementsRequest{
		Kind: dbdriver.RowUpdate, Columns: []string{"memo"}, PrimaryKeys: []string{"id"},
		Rows: []map[string]any{{"id": float64(1), "memo": "x"}},
	})
	require.NoError(t, err)
	assert.Equal(t, []string{"UPDATE <db>.<t> SET <memo> = 'x' WHERE <id> = '1' ONE ROW;"}, statements)
}

// multiRowDialect 能把几行写进一条 INSERT，每条最多 maxRows 行（0 表示不限）。
type multiRowDialect struct {
	rowsDialect
	maxRows int
}

func (d multiRowDialect) MaxInsertRows() int { return d.maxRows }

// multiRowDumpDialect 还能转储：合并多行 INSERT 是转储的细项。
type multiRowDumpDialect struct{ multiRowDialect }

func (multiRowDumpDialect) DumpSyntax() DumpSyntax { return DumpSyntax{} }

// multiRowWriter 在 dialect 上备好 t 表的 writer，要求它能合并多行。
func multiRowWriter(t *testing.T, dialect Dialect) dbdriver.MultiRowInsertWriter {
	t.Helper()
	db, mock, err := sqlmock.New(sqlmock.QueryMatcherOption(sqlmock.QueryMatcherEqual))
	require.NoError(t, err)
	t.Cleanup(func() { _ = db.Close() })
	expectColumnTypes(mock)
	writer, err := NewSession(db, dialect).PrepareRowStatements(context.Background(), "db", "t")
	require.NoError(t, err)
	multi, ok := writer.(dbdriver.MultiRowInsertWriter)
	require.True(t, ok, "a dialect implementing MultiRowInserter prepares a writer that merges rows")
	return multi
}

// 合并多行：表引用、列与修饰写一次，各行的值与每行一条时的字面量一字不差（N 前缀、引号、缺的列是 NULL），只有
// 一行的那条就是每行一条时的那条；没有行时是空列表。
func TestMultiRowInsertsWriteTheSameLiteralsAsOneStatementPerRow(t *testing.T) {
	writer := multiRowWriter(t, multiRowDialect{})
	req := dbdriver.RowStatementsRequest{
		Kind: dbdriver.RowInsert, Columns: []string{"id", "name", "memo"}, OmitDatabase: true, InsertModifier: "MOD",
		Rows: []map[string]any{
			{"id": float64(1), "name": "中文", "memo": nil},
			{"id": int64(2), "name": "O'Reilly"},
			{"id": float64(3), "name": "x", "memo": "a, b), (c"},
		},
	}

	merged, err := writer.MultiRowInsertStatements(req, 1<<20)
	require.NoError(t, err)
	assert.Equal(t, []string{
		"INSERT INTO <t> (<id>, <name>, <memo>) MOD VALUES ('1', N'中文', NULL), ('2', N'O''Reilly', NULL), ('3', N'x', 'a, b), (c');",
	}, merged)

	perRow, err := writer.RowStatements(req)
	require.NoError(t, err)
	for i, row := range req.Rows {
		one := req
		one.Rows = []map[string]any{row}
		alone, err := writer.MultiRowInsertStatements(one, 1<<20)
		require.NoError(t, err)
		assert.Equal(t, []string{perRow[i]}, alone)
	}

	none := req
	none.Rows = nil
	statements, err := writer.MultiRowInsertStatements(none, 1<<20)
	require.NoError(t, err)
	assert.Equal(t, []string{}, statements)

	update := req
	update.Kind = dbdriver.RowUpdate
	_, err = writer.MultiRowInsertStatements(update, 1<<20)
	require.Error(t, err)
}

// 每条不超过字符数上限：放不下下一行就另起一条，一行本身就超过上限时单独成一条；上限不大于 0 时每行一条。
func TestMultiRowInsertsStayWithinTheStatementSize(t *testing.T) {
	writer := multiRowWriter(t, multiRowDialect{})
	long := strings.Repeat("x", 200)
	req := dbdriver.RowStatementsRequest{
		Kind: dbdriver.RowInsert, Columns: []string{"id", "memo"},
		Rows: []map[string]any{{"id": int64(1), "memo": "a"}, {"id": int64(2), "memo": "b"}, {"id": int64(3), "memo": long}, {"id": int64(4), "memo": "d"}},
	}
	two := "INSERT INTO <db>.<t> (<id>, <memo>) VALUES ('1', 'a'), ('2', 'b');"

	statements, err := writer.MultiRowInsertStatements(req, len(two))
	require.NoError(t, err)
	assert.Equal(t, []string{
		two,
		"INSERT INTO <db>.<t> (<id>, <memo>) VALUES ('3', '" + long + "');",
		"INSERT INTO <db>.<t> (<id>, <memo>) VALUES ('4', 'd');",
	}, statements)

	perRow, err := writer.RowStatements(req)
	require.NoError(t, err)
	statements, err = writer.MultiRowInsertStatements(req, 0)
	require.NoError(t, err)
	assert.Equal(t, perRow, statements)
}

// 方言对一条 VALUES 的行数有上限时（SQL Server 的 1000 行），行再短、字符数上限再大，每条也不超过它。
func TestMultiRowInsertsStayWithinTheDialectsRowLimit(t *testing.T) {
	writer := multiRowWriter(t, multiRowDialect{maxRows: 2})
	rows := make([]map[string]any, 5)
	for i := range rows {
		rows[i] = map[string]any{"id": int64(i)}
	}

	statements, err := writer.MultiRowInsertStatements(dbdriver.RowStatementsRequest{Kind: dbdriver.RowInsert, Columns: []string{"id"}, Rows: rows}, 1<<20)
	require.NoError(t, err)
	assert.Equal(t, []string{
		"INSERT INTO <db>.<t> (<id>) VALUES ('0'), ('1');",
		"INSERT INTO <db>.<t> (<id>) VALUES ('2'), ('3');",
		"INSERT INTO <db>.<t> (<id>) VALUES ('4');",
	}, statements)
}

// 合并多行由方言开启：没实现 MultiRowInserter 的方言，以及自己写某些行整条语句的方言（InsertRowWriter，合并不了
// 它写的块），备好的 writer 都不能合并，转储照旧每行一条。
func TestOnlyMultiRowDialectsPrepareWritersThatMergeRows(t *testing.T) {
	for name, dialect := range map[string]Dialect{
		"plain":            rowsDialect{},
		"whole statements": multiRowBlockDialect{},
	} {
		t.Run(name, func(t *testing.T) {
			db, mock, err := sqlmock.New(sqlmock.QueryMatcherOption(sqlmock.QueryMatcherEqual))
			require.NoError(t, err)
			t.Cleanup(func() { _ = db.Close() })
			expectColumnTypes(mock)
			if _, ok := dialect.(InsertRowWriter); ok {
				expectRowKey(mock)
			}
			writer, err := NewSession(db, dialect).PrepareRowStatements(context.Background(), "db", "t")
			require.NoError(t, err)
			_, ok := writer.(dbdriver.MultiRowInsertWriter)
			assert.False(t, ok)
		})
	}
}

// multiRowBlockDialect 既能合并多行，又自己写某些行的整条语句。
type multiRowBlockDialect struct{ blockInsertDialect }

func (multiRowBlockDialect) MaxInsertRows() int { return 0 }

// 驱动描述的 DumpMultiRowInserts 从方言得出：能转储、能写行语句、实现了 MultiRowInserter 才算。
func TestInsertsMultipleRowsComesFromTheDialect(t *testing.T) {
	assert.True(t, InsertsMultipleRows(multiRowDumpDialect{}))
	assert.False(t, InsertsMultipleRows(multiRowDialect{}), "a dialect that does not dump")
	assert.False(t, InsertsMultipleRows(plainDumpDialect{}), "a dumping dialect without MultiRowInserter")
}
