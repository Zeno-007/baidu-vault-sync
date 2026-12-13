# Baidu Vault Sync

用同一个百度账号管理多个独立仓库。每个本地仓库连接一个云端仓库，打开后自动同步笔记和附件。支持通过二维码或加密链接复用应用配置。设置界面为中文。

**绑定前请确认目标仓库。** 连接会合并两端支持的文件，之后删除也会同步。建议先在空白测试库验证。网盘版本包含原始路径和内容，未做端到端加密。

## 第一次连接

1. 在[百度网盘开放平台](https://pan.baidu.com/union/console/applist)创建有文件读写权限的软件应用。每位用户使用自己的应用，个人自用可选择「个人使用」。
2. 进入 Obsidian 的第三方插件设置，启用 **Baidu Vault Sync**，填写应用名称、AppKey 和 SecretKey。点击「生成设备码」，在百度页面输入设备码，回到插件点击「已授权，读取仓库」。
3. 在已有笔记的首台设备上，选择「新建云端仓库」，确认云端名称和本地仓库后点「创建并开启同步」。每次新建都会产生独立编号，即使同名也不会自动合并。
4. 在其他设备打开对应的本地仓库，使用同一个百度应用和账号授权。在列表中核对名称和编号，选择「连接」→「绑定并开启同步」。新设备建议从空仓库开始。
5. 其他独立仓库也需首次启用插件并分别绑定。已绑定的仓库在打开时自动同步。插件不能操作未打开的独立仓库，手机应用挂起时同步可能中断。

## 扫码配对

在已授权的仓库点击「生成配对码」。目标仓库先启用插件，点击「扫码或粘贴链接」，选择二维码照片、粘贴加密链接或使用支持打开 Obsidian 链接的相机扫码。回到原设备点击「显示密钥」，在目标设备输入 16 位配对密钥，继续百度授权。目标设备会校验账号，再列出可连接的仓库。

配对仅传递加密的应用名称、AppKey、SecretKey、账号校验值和过期时间。每个仓库单独向百度获取令牌。配对使用 PBKDF2-SHA256 和 AES-GCM，插件在 10 分钟后拒绝导入。二维码和密钥一起泄露时可被离线解密，请分开保管。若设备不支持 Web Crypto 或扫码，可手动填写应用信息。

## 升级和解绑

- 从 0.4.1 更新时保留插件目录和 `data.json`。首次成功核对百度身份后，已有授权和同步组会迁移到新绑定，沿用原云端编号及版本记录。第一次同步会登记旧同步组名称。未登记的旧版本在列表中显示为「旧版仓库」，连接时需填写原同步组名称。
- 若多个本地仓库此前共用了同一个同步组，它们原本就在同一条版本历史中。升级不会自动拆分历史。需要独立存储时，请先备份并核对本地内容，再解绑并创建新的云端仓库。
- 「解除绑定」暂停同步并保留文件、历史版本和百度授权。「清除本机授权」清除当前仓库的本机密钥和令牌，并保留原绑定。更换百度账号前先解绑，再清除本机授权。绑定或配对的账号不一致时，插件会暂停同步。
- 点击「刷新仓库」可获取最新目录和各仓库的最近更新时间。云端更新时间表示最近的版本记录。插件只显示当前本地仓库的同步状态。
- 手动安装时使用同一 GitHub Release 中的 `main.js` 和 `manifest.json`，放入 `.obsidian/plugins/baidu-vault-sync/`。最低支持 Obsidian 1.8.7。

## 同步行为

- 编辑保存后约 350 毫秒发起同步。前台可选 1.5、5、15 秒检查一次。网络延迟、流量限制、系统挂起和大文件传输都会影响到达时间。切回前台或联网时会主动检查。
- 启动、手动同步和定期核对会扫描仓库及网盘版本。日常检查优先处理近期变化。单个文件最多 64 MiB，需要整文件读入内存。支持 Markdown、Canvas、Base、TXT、PDF、常见图片、音视频和部分 Office 文件。隐藏目录、插件配置和冲突副本排除在外。
- 插件运行期间在 Obsidian 删除已同步文件时，会发送删除标记。其他设备将文件移入仓库的 `.trash`。恢复时请将文件移回原路径后同步。插件关闭期间在外部删除的文件可能再次下载。
- 同一文件有多个并行版本时，按版本深度和版本标识选择主版本。其他不同内容保存在文件名带有 `.sync-conflict-` 的本地副本中。请手动合并所需内容。
- 网盘应用目录里以 `obs1-` 开头的文件保存版本和删除标记，`bvs1-` 文件登记仓库编号和名称。历史版本持续占用网盘空间。手动改名或删除单个版本可能破坏版本链。

## 账号、网络和隐私

插件免费使用，需要百度账号和自有的网盘开放平台应用。百度的开发者资格、访问权限、容量和调用限制由百度决定。本项目独立开发，与百度和 Obsidian 官方无隶属关系。

设备码、授权和续期请求发送到 `openapi.baidu.com`。账号身份核对、目录、版本上传和下载请求使用 `pan.baidu.com`、百度返回的 PCS 上传服务器及百度下载链接。应用凭证用于百度 OAuth。同步文件及路径通过 HTTPS 发往用户授权的百度网盘。插件没有开发者中转服务器或遥测服务。

应用密钥和令牌保存在当前设备的 Obsidian 仓库本地存储中，未额外加密。同步状态记录保存在插件的 `data.json` 中。请勿把本地配置、密钥或带令牌的完整网址放入公开仓库或问题报告。可点击「清除本机授权」移除本机凭证，并在百度账号授权管理中撤销授权。

## English

Connect each local vault to an independent cloud vault under one Baidu Netdisk account and application. Choose a cloud vault by its name and ID. Only open vaults with the plugin enabled can sync. The settings UI is in Chinese. An encrypted QR code can transfer application credentials to another device, which still needs its own Baidu authorization. Keep the QR and the pairing key separate. Test with a separate vault first. Deletions propagate to the other vaults' local trash. Resolve divergent edits using the local conflict copies.

This free integration requires a Baidu account and developer application. It connects directly to Baidu OAuth and Netdisk services. File contents and paths are uploaded over HTTPS without end-to-end encryption. Credentials are stored in device-local Obsidian storage without additional encryption. There is no developer relay or telemetry. Version files accumulate in your Netdisk quota.

## Build and verification

Use Node.js 22 or later. Run `npm ci`, then `npm test` to build the browser bundle and exercise it with simulated Obsidian vaults and a mock Baidu API. The tests cover incremental checks, conflicting edits, deletion, moves, multipart transfer retries authorization, same-name vault isolation, migration retries and encrypted pairing. Real-device and live Baidu testing of this release is pending.

## License

[MIT](LICENSE). The bundle includes [js-md5](https://github.com/emn178/js-md5) and [qr](https://github.com/paulmillr/qr) under their [MIT licenses](THIRD-PARTY-NOTICES.txt).
