// P2 双写一致性骨架（work-item-migration §3）。
// 当前基线尚无 work_item_write_mode=v2 的写入入口；待实现线提供接口后，
// 将这些 todo 替换为真实事务/崩溃注入断言，不在测试夹具中伪造生产双写逻辑。
import { test } from 'bun:test'

test.todo('P2 dual-write / crash before commit: neither table exposes a partial write; retry writes one consistent pair')
test.todo('P2 dual-write / crash after commit before response: retry with the same op_key returns the first work_item and creates no duplicate')
test.todo('P2 dual-write / crash after commit before outbox delivery: both table rows remain consistent and outbox recovery delivers once')
test.todo('P2 dual-write / same op_key retry: work_items and compatible member_tasks stay one-to-one and 100% consistent')
