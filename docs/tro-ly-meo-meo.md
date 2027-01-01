# API cho trợ lý Meo Meo

Các route `/api/assistant/*` để trợ lý giọng nói trên iMac đọc số liệu và quản lý kho. Mọi lệnh gửi header `x-assistant-secret` (bằng `ASSISTANT_API_SECRET` trong `.env`). Chỉ gọi được ngay trên iMac (`http://localhost:4000`); lệnh đi qua Cloudflare hoặc proxy bị từ chối. Không route nào trả tên, SĐT, địa chỉ khách.

Thêm `?shop=<một phần tên shop>` để xem shop khác; bỏ trống là Sugami. Riêng `orders-to-pack` và `revenue` chỉ có Sugami.

## Bật quyền thay đổi kho

Mặc định chỉ đọc. Đặt `ASSISTANT_WRITE=on` trong `.env` rồi khởi động lại API thì trợ lý mới lập, xác nhận và hủy được phiếu.

## Kho hàng

| Lệnh | Việc |
|------|------|
| `GET inventory?q=&view=` | Tồn theo mã hàng. `view`: `all`, `in` (còn), `out` (hết), `negative` (âm), `low` (dưới mức tối thiểu). Có `sort`, `dir`, `page`, `pageSize` |
| `GET inventory/:sku/movements?limit=30` | Thẻ kho của một mã, mới nhất trước |
| `GET stock-documents?type=&status=` | Danh sách phiếu (`receipt` nhập, `count` kiểm kho; `draft`, `confirmed`, `cancelled`) |
| `GET stock-documents/:code` | Chi tiết phiếu, kèm tồn hiện tại từng mã |
| `POST stock-documents` | Lập phiếu **nháp**, chưa đổi tồn |
| `POST stock-documents/:code/confirm` | Xác nhận phiếu: **tồn thay đổi** |
| `POST stock-documents/:code/cancel` | Hủy phiếu; phiếu đã xác nhận thì ghi biến động ngược lại |

Ví dụ nhập 10 cái giá vốn 50.000đ, rồi kiểm kho còn 7 cái:

```json
{ "type": "receipt", "reason": "Hàng về", "lines": [{ "sku": "ABC", "quantity": 10, "unitCost": 50000 }] }
{ "type": "count", "lines": [{ "sku": "ABC", "quantity": 7 }] }
```

`quantity` của phiếu kiểm là **số đếm được**, không phải số chênh lệch. Lý do phiếu tự thêm chữ "Meo Meo" để phân biệt với phiếu lập trên màn hình.

**Trợ lý phải đọc lại phiếu nháp và chờ chủ shop đồng ý rồi mới gọi `confirm`.** Nếu đang bật tự động đẩy tồn sang Pancake thì tồn mới cũng lên sàn.

## Đơn hàng và sản phẩm (chỉ đọc)

`GET orders-to-pack`, `GET revenue?period=`, `GET orders`, `GET products`. Tham số xem trong `apps/api/src/assistant/assistant.controller.ts`.

`revenue` và `orders` trả thêm `platformFee` (tổng phí sàn do Pancake gửi về, **chưa trừ** vào doanh thu) và `ordersWithFee` (số đơn đã có phí). Đơn sàn chưa có phí tính là 0, nên nếu `ordersWithFee` ít hơn số đơn sàn thì tổng phí còn thiếu. Nhóm theo sản phẩm (`groupBy=product`) không có phí vì phí tính theo đơn.
