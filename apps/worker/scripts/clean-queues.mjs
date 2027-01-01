// Dọn job cũ đã xong/đã lỗi trong Redis bằng queue.clean() của BullMQ (không đụng lịch lặp, waiting, active, delayed).
// Chạy ở thư mục gốc dự án:
//   node --env-file=.env apps/worker/scripts/clean-queues.mjs            (chỉ đếm)
//   node --env-file=.env apps/worker/scripts/clean-queues.mjs --commit   (dọn thật)
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';

const QUEUES = ['system', 'pancake'];
const KEEP_COMPLETED_MS = 3600_000; // giữ job xong trong 1 giờ gần nhất
const KEEP_FAILED = 100; // giữ 100 job lỗi mới nhất mỗi queue
const BATCH = 1000; // mỗi lượt nhỏ để không chặn Redis lâu

const commit = process.argv.includes('--commit');
if (!process.env.REDIS_URL) throw new Error('REDIS_URL is not set (run with --env-file=.env)');
const connection = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: null });

const snapshot = async (queue) => ({
  ...(await queue.getJobCounts('completed', 'failed', 'delayed', 'waiting', 'active')),
  schedulers: (await queue.getJobSchedulers()).map((s) => s.key).sort(),
});

/** clean() xóa từ job cũ nhất; dừng khi hết job đủ cũ hoặc đủ số cần xóa. */
async function clean(queue, type, graceMs, max = Infinity) {
  let removed = 0;
  while (removed < max) {
    const limit = Math.min(BATCH, max - removed);
    const ids = await queue.clean(graceMs, limit, type);
    removed += ids.length;
    if (ids.length < limit) break;
  }
  return removed;
}

try {
  for (const name of QUEUES) {
    const queue = new Queue(name, { connection });
    const before = await snapshot(queue);
    console.log(`[${name}] trước:`, JSON.stringify(before));
    if (commit) {
      const completed = await clean(queue, 'completed', KEEP_COMPLETED_MS);
      const failed = await clean(queue, 'failed', 0, Math.max(0, before.failed - KEEP_FAILED));
      const after = await snapshot(queue);
      console.log(`[${name}] đã xóa: ${completed} completed, ${failed} failed`);
      console.log(`[${name}] sau:`, JSON.stringify(after));
      if (JSON.stringify(after.schedulers) !== JSON.stringify(before.schedulers)) {
        throw new Error(`[${name}] danh sách lịch lặp thay đổi, hãy kiểm tra lại`);
      }
    }
    await queue.close();
  }
  if (!commit) console.log('Chỉ đếm, chưa xóa gì. Thêm --commit để dọn thật.');
} finally {
  await connection.quit();
}
