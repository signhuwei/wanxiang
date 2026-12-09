// CONTRACT-PENDING(D1/D2): /internal/result_submit is missing in server/src.
// Enable once the production route and its persisted-delivery contract are available.
import { test } from 'bun:test'

test.todo('D1: 同一 submit_key 重发返回原 receipt_id，只有一个交付')
test.todo('D2: 同 revision 不同内容返回 conflict + already_submitted')
