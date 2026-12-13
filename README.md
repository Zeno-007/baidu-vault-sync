# Baidu Vault Sync

通过自己的百度网盘开放平台应用，在电脑和手机间双向同步笔记、图片和附件。可选择前台检查间隔，离线修改产生冲突时会保留副本。设置界面为中文。

**首次使用请先备份，再用两个空白测试库确认同步方向。** 同步覆盖整个仓库内受支持的文件，包括删除操作。网盘上的历史版本含原始路径和内容，未做端到端加密。

## 连接设备

1. 用自己的百度账号进入[百度网盘开放平台](https://pan.baidu.com/union/console/applist)，完成开发者认证，创建可读写网盘文件的软件应用。自用可选择「个人使用」。每位用户需要自己的应用凭证。
2. 在每台设备的 Obsidian 中启用 **Baidu Vault Sync**。打开插件设置，填写同一应用的名称、AppKey、SecretKey 和同步组。不同仓库请使用不同的组名。
3. 点「生成设备码」，打开百度授权页，输入设备码。完成授权后返回设置，点「浏览器授权后，确认连接」。
4. 第一台设备创建测试笔记，点「立即双向同步」。第二台设备使用相同百度账号和同步组拉取笔记，再编辑并同步回第一台。
5. 确认两端内容后，分别开启自动同步。命令面板中的「立即同步」可随时执行完整核对。

手动安装或升级时，使用同一 GitHub Release 的 `main.js` 和 `manifest.json`，放入仓库的 `.obsidian/plugins/baidu-vault-sync/`，再重新加载插件。原「百度网盘双向同步」0.4.0 用户可沿用同一插件目录和同步组。升级时保留原来的 `data.json`，各端独立授权。

## 同步行为

- 编辑保存后约 350 毫秒发起同步。前台可选 1.5、5、15 秒检查一次。网络延迟、流量限制、系统挂起和大文件传输都会影响到达时间。切回前台或联网时会主动检查。
- 启动、手动同步和定期核对会扫描仓库及网盘版本。日常检查优先处理近期变化。单个文件最多 64 MiB，需要整文件读入内存。支持 Markdown、Canvas、Base、TXT、PDF、常见图片、音视频和部分 Office 文件。隐藏目录、插件配置和冲突副本排除在外。
- 插件运行期间在 Obsidian 删除已同步文件时，会发送删除标记。其他设备将文件移入仓库的 `.trash`。恢复时请将文件移回原路径后同步。插件关闭期间在外部删除的文件可能再次下载。
- 同一文件有多个并行版本时，按版本深度和版本标识选择主版本。其他不同内容保存在文件名带有 `.sync-conflict-` 的本地副本中。请手动合并所需内容。
- 网盘应用目录里以 `obs1-` 开头的文件保存版本和删除标记。历史版本持续占用网盘空间。手动改名或删除单个版本可能破坏版本链。

## 账号、网络和隐私

插件免费使用，需要百度账号和自有的网盘开放平台应用。百度的开发者资格、访问权限、容量和调用限制由百度决定。本项目独立开发，与百度和 Obsidian 官方无隶属关系。

设备码、授权和续期请求发送到 `openapi.baidu.com`。目录、版本上传和下载请求使用 `pan.baidu.com`、百度返回的 PCS 上传服务器及百度下载链接。应用凭证用于百度 OAuth。同步文件及路径通过 HTTPS 发往用户授权的百度网盘。插件没有开发者中转服务器或遥测服务。

应用密钥和令牌保存在当前设备的 Obsidian 仓库本地存储中，未额外加密。同步状态记录保存在插件的 `data.json` 中。请勿把本地配置、密钥或带令牌的完整网址放入公开仓库或问题报告。可点击「清除本机授权」移除本机凭证，并在百度账号授权管理中撤销授权。

## English

Sync notes and attachments through your own Baidu Netdisk application. The settings UI is in Chinese. Use the same Baidu account, application and group on each device. Test with a separate vault first. Deletions propagate to the other vaults' local trash. Resolve divergent edits using the local conflict copies.

This free integration requires a Baidu account and developer application. It connects directly to Baidu OAuth and Netdisk services. File contents and paths are uploaded over HTTPS without end-to-end encryption. Credentials are stored in device-local Obsidian storage without additional encryption. There is no developer relay or telemetry. Version files accumulate in your Netdisk quota.

## Build and verification

Use Node.js 22 or later. Run `npm ci`, then `npm test` to build the browser bundle and exercise it with simulated Obsidian vaults and a mock Baidu API. The tests cover incremental checks, conflicting edits, deletion, moves, multipart transfer retries and authorization. Real-device and live Baidu testing of this release is pending.

## License

[MIT](LICENSE). The bundle includes [js-md5](https://github.com/emn178/js-md5) under its [MIT license](THIRD-PARTY-NOTICES.txt).
