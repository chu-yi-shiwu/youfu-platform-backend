# 主站小程序 5.10.5 移动盘点发版记录（2026-11-30）

## 1. 版本与代码

| 项 | 值 |
| --- | --- |
| 仓库 | `chu-yi-shiwu/youfu-platform-mp` |
| commit | `d4e08b248136d6dfdc0d1599158fafe74baf074e` |
| tag | `release-20261130-mp-5.10.5` |
| 版本 | 5.10.5 |
| appid | `wxb99197ac59cfa519` |
| manifest | 268 文件；digest `b20fe29dde63426c10a00bc94f803ac5d5727234b63065977914c0492e915e7c` |
| 测试 | `node --test` 78 / 78 |

功能：

- 工作台「盘点」入口（`asset.stocktake.execute`）；
- 盘点列表 / 详情；
- `wx.scanCode` 相机扫码 + 手输；
- `client_scan_id` 幂等；
- 离线队列，联网后 50 条/批补传；
- 复用后端 `/mobile/stocktakes`，不新增后端分支。

## 2. 上传方式

使用 `miniprogram-ci`，从 **release tag 的干净 worktree** 上传：

```text
worktree: C:\Users\Administrator\AppData\Local\Temp\opencode\mp-5.10.5-clean
node:     C:\Users\Administrator\.workbuddy\binaries\node\versions\22.22.2-6\node.exe
script:   upload_experience.js
```

为什么用干净 worktree：主工作区当时有未提交的能源项目改动，覆盖了 `app.js` 的 `VERSION_DESC`；直接从主工作区上传会把未提交工作混进 5.10.5。干净 worktree 只含 tag 内代码。

上传结果：

```text
version=5.10.5
desc=v5.10.5: v5.10.5：移动盘点（列表/扫码/离线补传）；worker 渠道 mp，PC 管理端仍 403。
files=169
zip=495,419 bytes
subPackageInfo __FULL__=731,422 bytes
状态=已进「开发版本」列表
```

**没有**自动设为体验版；`ci.upload` 只上传开发版。

## 3. 预览码

```text
Windows: C:\Users\Administrator\Documents\youfu-mp-5.10.5-preview.png
sha256:  7d971e5a112cb5ff4278ab38de8308f0c8d7f9330820aac99baf0db37ca915c0
有效期:  约 25 分钟（每次 preview 刷新）
```

预览码仅供体验成员扫码，过期后重新执行：

```bash
node preview_now.js
```

## 4. 设为体验版（需微信公众平台管理员）

1. 登录 `mp.weixin.qq.com`；
2. 管理 → 版本管理 → 开发版本；
3. 找到 `v5.10.5`，点「设为体验版」；
4. 生成体验版二维码，分发给后勤设备科体验成员。

开发版/预览码不等于体验版，未经此步不能作为现场正式入口。

## 5. 真机验收清单

用 HQ001（手机号 `15973538488`）或任一 CSV 账号：

```text
登录：租户 zixing-hospital，手机号 + CSV 初始密码
工作台：出现「盘点」
进入：能看到管理员指定给本人/本科室的 running 计划
扫码：相机扫资产码 / 手输资产编号
进度：已扫数、正常/不符/盘盈/盘亏实时更新
弱网：断网扫码提示离线保存；恢复网络后自动补传
幂等：同一码重试不重复计数
```

PC 端同步验证：管理员创建计划时指定执行科室/执行人，启动；worker 扫码后 PC 进度可见；提交/审批仍由 PC 管理员完成。

## 6. 边界

- 未上传体验版、未提交审核；
- pilot 小程序未同步；
- 主工作区未提交的能源项目改动未包含在 5.10.5 内；
- H5 相机扫码未做，H5 仍手输/USB 扫码枪；小程序有原生相机扫码。
