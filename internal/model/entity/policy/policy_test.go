package policy

import (
	"testing"

	. "github.com/smartystreets/goconvey/convey"
)

// 各策略类型的 IsEmpty 决定 SetXxxPolicy 是否清空列（jsonfield.MarshalOrClear）：
// 空策略必须判空，任一字段有值就必须判非空。六个类型形状相同，合成一张表——
// 漏掉某个字段的回归仍会落在该类型对应的那一行上。
func TestPolicyIsEmpty(t *testing.T) {
	cases := []struct {
		name   string
		policy interface{ IsEmpty() bool }
		want   bool
	}{
		{"CommandPolicy 空策略", &CommandPolicy{}, true},
		{"CommandPolicy 有 AllowList", &CommandPolicy{AllowList: []string{"ls"}}, false},
		{"CommandPolicy 有 DenyList", &CommandPolicy{DenyList: []string{"rm -rf *"}}, false},
		{"CommandPolicy 有 Groups", &CommandPolicy{Groups: []string{BuiltinLinuxReadOnly}}, false},
		{"QueryPolicy 空策略", &QueryPolicy{}, true},
		{"QueryPolicy 有 AllowTypes", &QueryPolicy{AllowTypes: []string{"SELECT"}}, false},
		{"QueryPolicy 有 DenyTypes", &QueryPolicy{DenyTypes: []string{"DROP"}}, false},
		{"QueryPolicy 有 DenyFlags", &QueryPolicy{DenyFlags: []string{"no_where_delete"}}, false},
		{"QueryPolicy 有 Groups", &QueryPolicy{Groups: []string{BuiltinSQLReadOnly}}, false},
		{"RedisPolicy 空策略", &RedisPolicy{}, true},
		{"RedisPolicy 有 AllowList", &RedisPolicy{AllowList: []string{"GET"}}, false},
		{"RedisPolicy 有 DenyList", &RedisPolicy{DenyList: []string{"FLUSHALL"}}, false},
		{"RedisPolicy 有 Groups", &RedisPolicy{Groups: []string{BuiltinRedisReadOnly}}, false},
		{"MongoPolicy 空策略", &MongoPolicy{}, true},
		{"MongoPolicy 有 AllowTypes", &MongoPolicy{AllowTypes: []string{"find"}}, false},
		{"MongoPolicy 有 DenyTypes", &MongoPolicy{DenyTypes: []string{"dropDatabase"}}, false},
		{"MongoPolicy 有 Groups", &MongoPolicy{Groups: []string{BuiltinMongoReadOnly}}, false},
		{"KafkaPolicy 空策略", &KafkaPolicy{}, true},
		{"KafkaPolicy 有 AllowList", &KafkaPolicy{AllowList: []string{"topic.read *"}}, false},
		{"KafkaPolicy 有 DenyList", &KafkaPolicy{DenyList: []string{"topic.delete *"}}, false},
		{"KafkaPolicy 有 Groups", &KafkaPolicy{Groups: []string{BuiltinKafkaMetadataReadOnly}}, false},
		{"OSSPolicy 空策略", &OSSPolicy{}, true},
		{"OSSPolicy 有 AllowList", &OSSPolicy{AllowList: []string{"object.read *"}}, false},
		{"OSSPolicy 有 DenyList", &OSSPolicy{DenyList: []string{"object.presign.write *"}}, false},
		{"OSSPolicy 有 Groups", &OSSPolicy{Groups: []string{BuiltinOSSReadOnly}}, false},
	}
	for _, c := range cases {
		Convey(c.name, t, func() {
			So(c.policy.IsEmpty(), ShouldEqual, c.want)
		})
	}
}

// 默认策略是新建资产时的安全地板：不能为空，且必须引用"只读 + 危险命令拒绝"
// 两个内置组。七个类型断言形状相同，合成一张表。
func TestDefaultPolicies(t *testing.T) {
	command := DefaultCommandPolicy()
	query := DefaultQueryPolicy()
	redis := DefaultRedisPolicy()
	mongo := DefaultMongoPolicy()
	kafka := DefaultKafkaPolicy()
	oss := DefaultOSSPolicy()
	etcd := DefaultEtcdPolicy()

	cases := []struct {
		name   string
		policy interface{ IsEmpty() bool }
		groups []string
		want   []string
	}{
		{"DefaultCommandPolicy", command, command.Groups, []string{BuiltinLinuxReadOnly, BuiltinDangerousDeny}},
		{"DefaultQueryPolicy", query, query.Groups, []string{BuiltinSQLReadOnly, BuiltinSQLDangerousDeny}},
		{"DefaultRedisPolicy", redis, redis.Groups, []string{BuiltinRedisReadOnly, BuiltinRedisDangerousDeny}},
		{"DefaultMongoPolicy", mongo, mongo.Groups, []string{BuiltinMongoReadOnly}},
		{"DefaultKafkaPolicy", kafka, kafka.Groups, []string{BuiltinKafkaMetadataReadOnly, BuiltinKafkaDangerousDeny}},
		{"DefaultOSSPolicy", oss, oss.Groups, []string{BuiltinOSSReadOnly, BuiltinOSSDangerousDeny}},
		{"DefaultEtcdPolicy", etcd, etcd.Groups, []string{BuiltinEtcdReadOnly, BuiltinEtcdDangerousDeny}},
	}
	for _, c := range cases {
		Convey(c.name, t, func() {
			So(c.policy.IsEmpty(), ShouldBeFalse)
			for _, g := range c.want {
				So(c.groups, ShouldContain, g)
			}
		})
	}
}
