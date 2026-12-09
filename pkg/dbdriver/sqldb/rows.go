package sqldb

import (
	"context"
	"database/sql"
	"fmt"
	"strings"

	"github.com/opskat/opskat/pkg/dbdriver"
)

// RowWriter 是方言里「怎么把行写进表」的那一半：字面量的写法与只改一行的 UPDATE。表引用与
// 标识符的引号沿用 Tables。
//
// 实现 Dialect 的类型同时实现 Tables 与 RowWriter 才生成行语句；没实现的方言，
// Session.PrepareRowStatements 返回 dbdriver.ErrUnsupported。
type RowWriter interface {
	// Literals 返回在这条连接上写字面量的规则（规则随会话设置变化的方言在这里查，如 MySQL
	// 的 sql_mode）。
	Literals(ctx context.Context, conn *sql.Conn) (Literals, error)
	// UpdateRowSQL 是只改一行的 UPDATE 语句（含末尾分号）。set / where 已写好，不含关键字。
	UpdateRowSQL(tableRef, set, where string) string
}

// EqualityComparer 是方言里「按原值定位一行时，一列怎么与它的原值比较」：表格编辑在没有主键时、
// 「复制为 UPDATE」都按原值定位。没实现的方言写成 col = 字面量；有的类型不能用 = 比较的方言（Oracle
// 的 LOB，报 ORA-00932）在这里换成别的写法，如 DBMS_LOB.COMPARE(col, 字面量) = 0。原值是 NULL 的
// 列不经过它，一律写成 col IS NULL。
type EqualityComparer interface {
	// EqualitySQL 是 column（已加引号）等于 literal（已按列类型写好、不是 NULL 的字面量）的条件。
	// columnType 是这一列的类型文本（TableColumn.Type）；表的列里没有这一列时为空串。
	EqualitySQL(columnType, column, literal string) string
}

// InsertRowWriter 是方言里「某一行的 INSERT 要不要整条自己写」：默认的 INSERT INTO t (列) VALUES (值);
// 放不下的行（Oracle 放不进一条字面量的 LOB，要写成先插入空 LOB 再分段追加的 PL/SQL 块，以单独
// 一行 / 结尾；追加的内容多时写成几个块，后面的块按定位列找到这一行再追加）由它写出完整语句。只用于
// 行语句生成器（RowStatementWriter：转储、复制为 INSERT、导出为 SQL）的 RowInsert；RowUpdate 与
// 表格编辑（RowEditor）不经过它。内置驱动都不实现。
type InsertRowWriter interface {
	// InsertRowKey 在 PrepareRowStatements 的那条连接上查出能定位表里一行的列（如主键，没有时一个各列
	// 都非空的唯一键），交给这张表每一行的 InsertRow.Key；没有这样的列时返回 nil。返回 error 时备
	// writer 失败。
	InsertRowKey(ctx context.Context, conn *sql.Conn, database, table string) ([]string, error)
	// RowInsertStatement 为一行写出完整语句（自带结尾的分号或 /，可以是依次执行的几条）；ok 为假表示
	// 这一行不用它，回落到默认 INSERT。返回 error 时整个请求失败。
	RowInsertStatement(row InsertRow) (statement string, ok bool, err error)
}

// MultiRowInserter 是方言里「一条 INSERT 能写几行」：实现它即声明库认得 INSERT INTO t (列) VALUES (…), (…);，
// 备好的 writer 能把几行合并成一条（dbdriver.MultiRowInsertWriter，转储的「合并多行 INSERT」）。驱动描述的
// DumpMultiRowInserts 就是它（InsertsMultipleRows）。同时实现 InsertRowWriter 的方言不合并：它自己写的整条
// 语句合并不进 VALUES。
type MultiRowInserter interface {
	// MaxInsertRows 是一条 VALUES 最多能写的行数（SQL Server 的 1000）；0 表示库没有行数上限。
	MaxInsertRows() int
}

// InsertsMultipleRows 报告方言的转储能把行合并成多行 INSERT（能转储、能写行语句、实现了 MultiRowInserter），即
// 驱动描述的 DumpMultiRowInserts。
func InsertsMultipleRows(dialect Dialect) bool {
	_, dumps := dialect.(DumpDialect)
	_, writes := dialect.(RowWriter)
	_, merges := dialect.(MultiRowInserter)
	return dumps && writes && merges
}

// InsertRow 是 InsertRowWriter 写一行语句要的全部：表引用、列（按语句里的次序，带类型与值）、
// 引号与字面量规则。
type InsertRow struct {
	// TableRef 是已按 RowStatementsRequest.OmitDatabase 取好的表引用。
	TableRef string
	// Columns 是写入的列，次序同 RowStatementsRequest.Columns；行里没有的列 Value 为 nil。
	Columns []InsertColumn
	// Modifier 是 RowStatementsRequest.InsertModifier（可为空）：默认 INSERT 把它写在列与 VALUES 之间；
	// 自己写整条语句的方言自行决定是否适用。
	Modifier string
	// Quote 给标识符加引号（Tables.QuoteIdent）。
	Quote func(string) string
	// Literals 是这条连接上的字面量规则。
	Literals Literals
	// Key 是 InsertRowWriter.InsertRowKey 为这张表查出的定位一行的列，没有时为 nil。
	Key []string
}

// InsertColumn 是 InsertRow 里的一列。
type InsertColumn struct {
	Name string
	// Type 是列类型文本（TableColumn.Type）；表的列里没有这一列时为空串。
	Type string
	// Value 是这一行这一列的值，含义同 RowStatementsRequest.Rows。
	Value any
}

// PrepareRowStatements 在一条连接上查表的列类型与方言的字面量规则（方言实现了 InsertRowWriter 时
// 还有定位一行的列），用完即还；交回的 writer 只按它们生成语句，不再碰数据库。
func (s *Session) PrepareRowStatements(ctx context.Context, database, table string) (dbdriver.RowStatementWriter, error) {
	tables, err := s.tables()
	if err != nil {
		return nil, err
	}
	writer, ok := s.dialect.(RowWriter)
	if !ok {
		return nil, fmt.Errorf("%w: this driver does not generate row statements", dbdriver.ErrUnsupported)
	}
	return onConn(ctx, s, func(conn *sql.Conn) (dbdriver.RowStatementWriter, error) {
		columns, err := tables.TableColumns(ctx, conn, database, table)
		if err != nil {
			return nil, fmt.Errorf("query columns: %w", err)
		}
		literals, err := writer.Literals(ctx, conn)
		if err != nil {
			return nil, err
		}
		w := s.rowSQL(tables, writer, tables.TableRef(database, table), columns, literals)
		w.bareRef = tables.TableRef("", table)
		if w.inserter != nil {
			if w.key, err = w.inserter.InsertRowKey(ctx, conn, database, table); err != nil {
				return nil, fmt.Errorf("query row key: %w", err)
			}
			return w, nil
		}
		if merger, ok := s.dialect.(MultiRowInserter); ok {
			return multiRowSQL{rowSQL: w, maxRows: merger.MaxInsertRows()}, nil
		}
		return w, nil
	})
}

// rowSQL 是在 tableRef 这张表上按会话方言写行语句：字面量按 columns 里的列类型写，按原值定位时
// 一列怎么比较取自 EqualityComparer。
func (s *Session) rowSQL(tables Tables, writer RowWriter, tableRef string, columns []TableColumn, literals Literals) rowSQL {
	types := make(map[string]string, len(columns))
	for _, column := range columns {
		types[column.Name] = column.Type
	}
	equality := func(_, column, literal string) string { return column + " = " + literal }
	if comparer, ok := s.dialect.(EqualityComparer); ok {
		equality = comparer.EqualitySQL
	}
	inserter, _ := s.dialect.(InsertRowWriter)
	return rowSQL{
		inserter: inserter,
		tableRef: tableRef,
		quote:    tables.QuoteIdent,
		literals: literals,
		types:    types,
		equality: equality,
		update:   writer.UpdateRowSQL,
	}
}

// rowSQL 是写一张表的行语句所需的方言部分。
type rowSQL struct {
	tableRef string
	// bareRef 是不带库名的表引用（RowStatementsRequest.OmitDatabase）。
	bareRef string
	// inserter 非空时先问它某一行的 INSERT 要不要整条自己写；key 是它查出的定位列（InsertRow.Key）。
	inserter InsertRowWriter
	key      []string
	quote    func(string) string
	literals Literals
	// types 是列名到列类型文本；表的列里没有的列不在其中。
	types    map[string]string
	equality func(columnType, column, literal string) string
	update   func(tableRef, set, where string) string
}

// literal 把 column 列的一个值按列类型写成字面量。
func (w rowSQL) literal(column string, value any) (string, error) {
	return w.literals.Literal(value, w.types[column])
}

// RowStatements 为每行生成一条语句，只生成，不碰数据库。
func (w rowSQL) RowStatements(req dbdriver.RowStatementsRequest) ([]string, error) {
	if req.Kind != dbdriver.RowInsert && req.Kind != dbdriver.RowUpdate {
		return nil, fmt.Errorf("unknown row statement kind %q", req.Kind)
	}
	statements := make([]string, 0, len(req.Rows))
	for _, row := range req.Rows {
		statement, err := w.statement(req, row)
		if err != nil {
			return nil, err
		}
		statements = append(statements, statement)
	}
	return statements, nil
}

// ref 是请求要的表引用：OmitDatabase 时不带库名。
func (w rowSQL) ref(req dbdriver.RowStatementsRequest) string {
	if req.OmitDatabase {
		return w.bareRef
	}
	return w.tableRef
}

func (w rowSQL) statement(req dbdriver.RowStatementsRequest, row map[string]any) (string, error) {
	tableRef := w.ref(req)
	if req.Kind == dbdriver.RowInsert {
		if w.inserter != nil {
			columns := make([]InsertColumn, len(req.Columns))
			for i, column := range req.Columns {
				columns[i] = InsertColumn{Name: column, Type: w.types[column], Value: row[column]}
			}
			statement, ok, err := w.inserter.RowInsertStatement(InsertRow{
				TableRef: tableRef, Columns: columns, Modifier: req.InsertModifier, Quote: w.quote, Literals: w.literals, Key: w.key,
			})
			if err != nil || ok {
				return statement, err
			}
		}
		values, err := w.insertValues(req.Columns, row)
		if err != nil {
			return "", err
		}
		return w.insertHead(tableRef, req) + " (" + strings.Join(values, ", ") + ");", nil
	}

	set := make([]string, len(req.Columns))
	for i, column := range req.Columns {
		value, err := w.literal(column, row[column])
		if err != nil {
			return "", err
		}
		set[i] = w.quote(column) + " = " + value
	}
	keys := req.PrimaryKeys
	if len(keys) == 0 {
		keys = req.Columns
	}
	where, err := w.where(keys, row)
	if err != nil {
		return "", err
	}
	return w.update(tableRef, strings.Join(set, ", "), where), nil
}

// insertHead 是默认 INSERT 在各行的值之前的部分："INSERT INTO 表引用 (列, …)[ 修饰] VALUES"。
func (w rowSQL) insertHead(tableRef string, req dbdriver.RowStatementsRequest) string {
	names := make([]string, len(req.Columns))
	for i, column := range req.Columns {
		names[i] = w.quote(column)
	}
	modifier := ""
	if req.InsertModifier != "" {
		modifier = " " + req.InsertModifier
	}
	return "INSERT INTO " + tableRef + " (" + strings.Join(names, ", ") + ")" + modifier + " VALUES"
}

// insertValues 是一行在默认 INSERT 里各列的字面量，按 columns 的次序。
func (w rowSQL) insertValues(columns []string, row map[string]any) ([]string, error) {
	values := make([]string, len(columns))
	for i, column := range columns {
		value, err := w.literal(column, row[column])
		if err != nil {
			return nil, err
		}
		values[i] = value
	}
	return values, nil
}

// multiRowSQL 是方言实现了 MultiRowInserter（且没有实现 InsertRowWriter）时备好的 writer：还能把几行合并成一条
// INSERT（dbdriver.MultiRowInsertWriter）。
type multiRowSQL struct {
	rowSQL
	// maxRows 是方言的 MaxInsertRows。
	maxRows int
}

// MultiRowInsertStatements 把各行写成默认 INSERT 的值，再按 maxSize 与方言的行数上限合并（valuesStatements，与
// 导入的多行 INSERT 同一套）：只有一行的那条与 RowStatements 给它的一字不差。
func (w multiRowSQL) MultiRowInsertStatements(req dbdriver.RowStatementsRequest, maxSize int) ([]string, error) {
	if req.Kind != dbdriver.RowInsert {
		return nil, fmt.Errorf("multi-row statements are inserts, not %q", req.Kind)
	}
	rows := make([][]string, len(req.Rows))
	for i, row := range req.Rows {
		values, err := w.insertValues(req.Columns, row)
		if err != nil {
			return nil, err
		}
		rows[i] = values
	}
	return valuesStatements(w.insertHead(w.ref(req), req), "", rows, maxSize, w.maxRows), nil
}

// where 是按 keys 列的值定位 row 的条件（不含关键字）：NULL 写成 IS NULL，其余按方言的相等比较
// （见 EqualityComparer）。
func (w rowSQL) where(keys []string, row map[string]any) (string, error) {
	where := make([]string, len(keys))
	for i, column := range keys {
		if row[column] == nil {
			where[i] = w.quote(column) + " IS NULL"
			continue
		}
		value, err := w.literal(column, row[column])
		if err != nil {
			return "", err
		}
		where[i] = w.equality(w.types[column], w.quote(column), value)
	}
	return strings.Join(where, " AND "), nil
}
