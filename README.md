# 共享工厂工序交割
工厂在无法连网时可把订单、各工位确认及验收单交给另一位管理员独立复核。输入是一个本地卷清单，每项写明 `file` 和 `path`。支持两代卷。旧版依照明确的记录长度，新版额外核对记录内容校验值。如果下一条边界不可确定，继续接收其他独立卷并保留这份卷已有的完整前段。一个卷不超过 8 MiB，批次不超过 24 MiB。
账面工序依次为裁片、缝制和整形。每一步必须和订单指定位置、材料、时间吻合；上一工序获得确认后，下一个工位才能接收对应数量。晚到撤回会影响现时办理。已经留存的交割凭据可以脱离原卷回查，当前能否读取原文件需要另一次核验。

在准备好的 Node.js 环境运行 `npm test` 检查工作台，运行 `npm run acceptance` 看一个旧卷、一个尾部残缺新卷及补齐后的交割过程。所有示例均为本地合成数据。

```sh
npm run build
node dist/src/main.js catalog manifest.json 10
node dist/src/main.js order manifest.json NORTH 42
node dist/src/main.js route manifest.json NORTH 42
node dist/src/main.js settle manifest.json NORTH 42 4096 receipt.json
node dist/src/main.js read-receipt receipt.json
node dist/src/main.js recheck manifest.json receipt.json
```

命令的时间为本地工作台的逻辑分钟。交割额度统计原卷中实际需要复核的正文物理字节，生成的 JSON 回执包含来源范围、各订单交割决定及供独立复核所需的正文。写入回执时如已存在同名文件，系统会保留原存档并报告冲突。
