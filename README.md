# Baidu Vault Sync

用同一个百度账号管理多个独立仓库。每个本地仓库连接一个云端仓库，打开后自动同步笔记和附件。支持通过二维码或加密链接复用应用配置。设置界面为中文。

**从 0.5.0 或更早的版本升级时，旧绑定会暂停，需要核对一次。** 如果已经混入其他仓库的文件，请勿恢复旧绑定或直接删除混入的文件。删除会随同步传到其他设备。新建云端仓库默认引导开启**端到端加密**（AES-256-GCM），已有的明文云端仓库也可一键升级为端到端加密；未开启加密的仓库内容以明文存储在百度网盘。

## 第一次连接

1. 在[百度网盘开放平台](https://pan.baidu.com/union/console/applist)创建有文件读写权限的软件应用。每位用户使用自己的应用，个人自用可选择「个人使用」。
2. 进入 Obsidian 的第三方插件设置，启用 **Baidu Vault Sync**，填写应用名称、AppKey 和 SecretKey。点击「生成设备码」，在百度页面输入设备码，回到插件点击「已授权，读取仓库」。
3. 在已有笔记的首台设备上，选择「新建云端仓库」，确认云端名称和本地仓库后点「创建并开启同步」。每次新建都会产生独立编号，即使同名也不会自动合并。
4. 在其他设备为每个云端编号分别打开一个空的本地仓库，使用同一个百度应用和账号授权。在列表中核对名称和编号，选择「连接」→「绑定并开启同步」。首次连接已有编号时，如果本地有可同步的文件，插件会阻止合并。
5. 其他独立仓库也需首次启用插件并分别绑定。已绑定的仓库在打开时自动同步。插件不能操作未打开的独立仓库，手机应用挂起时同步可能中断。

## 多设备快速授权与同设备一键复用

- **跨设备免网页验证**：在已授权的仓库点击「生成快速授权码」（默认开启「附带百度登录凭证」，加密仓库默认同时开启「附带端到端加密口令」）。在目标设备打开插件，点击「扫码或粘贴快速授权」，选择二维码照片、粘贴加密链接或系统扫码打开，输入 16 位配对密钥即可**直接完成百度授权并读取云端仓库，无需跳转浏览器或输入设备码**。若关闭「附带百度登录凭证」，则仅传递应用配置，目标设备仍需独立走百度网页设备码授权。
- **同设备多仓库一键复用**：在同一台电脑或手机上打开其他未授权本地仓库时，设置页会自动识别本机已授权的百度账号，点击「一键复用本机授权」即可直接登录并列出云端仓库，且同机多仓库续期令牌会自动协同共享，不会互相挤掉。

快速授权分享使用 16 位配对密钥 + PBKDF2-SHA256（31 万次迭代）+ AES-256-GCM 加密，链接在 10 分钟后失效。请仅在自己的设备间使用，并将二维码/链接与 16 位密钥分开保管。若设备不支持 Web Crypto 或扫码，仍可手动填写应用信息走设备码授权。

## 升级和解绑

- 从 0.5.0 或更早版本升级时，旧绑定的手动和自动同步均暂停。若本地和云端内容均正确，请在「仓库管理」点「核对原绑定」，确认后再选择「立即同步」或「开启自动同步」。已经分配了独立编号的新版绑定无需重复核对。
- 同一个 Obsidian 本地存储环境中，同一百度账号和应用的同一个云端编号只能被一个本地仓库占用。换库前先在原仓库解除绑定。此检查依赖设备本地存储，无法检测不同存储环境或其他设备的绑定。

- 从 0.4.1 更新时保留插件目录和 `data.json`。首次成功核对百度身份后，已有授权和同步组会迁移到新绑定，沿用原云端编号及版本记录。第一次同步会登记旧同步组名称。未登记的旧版本在列表中显示为「旧版仓库」，连接时需填写原同步组名称。
- 若多个本地仓库此前共用了同一个同步组，它们原本就在同一条版本历史中。升级不会自动拆分历史。请在所有设备上暂停同步，备份各端文件，核对各端独有的改动。将分好的笔记和附件分别复制到全新的本地仓库，不要复制 `.obsidian`。在每个新仓库分别选「新建云端仓库」，核对编号各不相同。其他设备分别用空仓库连接对应新编号。保留原始备份和旧云端版本直至确认完整。
- 「解除绑定」暂停同步并保留文件、历史版本和百度授权。如果原云端仓库仍在同步列表中，带有旧同步记录的本地仓库默认不能直接改投新编号，可重新连接上次已核对的编号；若原云端仓库已移入回收站、已从网盘删除或已不存在，可直接选择「新建云端仓库」重新上传，插件会自动清理失效的旧记录。若原云端仍存在但你确认要将本仓库作为全新独立云端上传，可在未绑定状态下点击「清除本地同步记录」（不删除任何本地或云端文件）后再新建。「清除本机授权」清除当前仓库的本机密钥和令牌，并保留原绑定。更换百度账号前先解绑，再清除本机授权。绑定或配对的账号不一致时，插件会暂停同步。
- 点击「刷新仓库」可获取最新目录和各仓库的最近更新时间。云端更新时间表示最近的版本记录。插件只显示当前本地仓库的同步状态。
- 手动安装时使用同一 GitHub Release 中的 `main.js` 和 `manifest.json`，放入 `.obsidian/plugins/baidu-vault-sync/`。最低支持 Obsidian 1.8.7。

## 管理云端仓库

从 0.6.0 起，在「设置 → Baidu Vault Sync → 管理云端仓库」中可以查看当前百度账号和应用下的各个仓库、编号、本机绑定状态、最近版本时间、版本数和文件总大小。版本数包括同一文件的多个版本和删除记录。空间统计按文件大小相加，实际配额以百度网盘为准。

1. **先核对备份。** 在所有设备上检查本地文件并解除目标编号的绑定。插件会阻止删除它检测到的本机已绑定仓库，无法检测其他设备上的绑定。请先将各端都更新到 0.6.0 或以上，旧版本可能重新上传。已经混合的仓库请等各端分离并核对完整后再处理。
2. **移入回收站。** 核对完整编号，点击「确认移入回收站」。仓库从可连接列表隐藏，全部版本仍在网盘，占用空间。在插件的「回收站」中点击「还原」可以撤销。其他设备读到标记后会暂停同步，不影响本地文件。
3. **从网盘删除。** 在插件回收站选中目标，点「从网盘删除」，输入编号前 8 位并确认。插件重新核对账号、编号和文件清单，分批删除目标的名称及全部历史版本。在网盘中只留下一个含编号和状态的停用标记。此操作开始后，插件无法还原。如果中断，请刷新回收站，核对后选择「继续清理」。不要手动清理应用目录中的标记或版本文件。

插件回收站与百度网盘回收站分开管理。按[百度网盘管理文件 FAQ](https://pan.baidu.com/union/doc/faq/管理文件/)，通过接口删除的文件会进入百度网盘回收站。保留时间和实际可恢复范围以百度网盘为准。删除整个云端仓库不会删除本地笔记。

## 同步行为

- 编辑保存后约 350 毫秒发起同步，上传前并行预读本地文件与检查云端控制标记。前台可选 1.5、5、15 秒检查一次。内置全链路加速优化：本地文件 `stat` 变更快速跳过缓存、可压缩文本与插件流式无损压缩、批量查询下载链接（每批最多 100 个文件）、上传节点域名缓存、大文件分片并发上传、多文件全双工自适应并发池（遇到百度限频自动降速退避）以及本地账本合并落盘。切回前台或联网时会主动检查。
- **端到端加密（E2EE）**：
  - 新建云端仓库默认引导开启端到端加密，可一键生成 24 位高强度口令或自定义口令；已有的明文云端仓库也可在设置中点击「开启端到端加密」平滑过渡，插件会自动以密文重新上传并兼容读取历史明文版本。
  - 使用 PBKDF2-SHA256（31 万次迭代）与 HKDF-SHA256 派生独立加密密钥、文件名盲化密钥（HMAC-SHA256）与口令校验密钥，并在本机通过 AES-256-GCM（带 AAD 防篡改绑定）对笔记内容、原始路径、删除标记及第三方插件包和设置进行端到端加密后上传。
  - 加密口令保存在本机仓库存储中，可在设置中随时查看备份或通过配对二维码加密传给新设备。**请务必离线备份加密口令，忘记口令将无法恢复云端密文数据。**
- 启动、手动同步和定期核对会扫描仓库及网盘版本。日常检查优先处理近期变化。单个文件最多 64 MiB，需要整文件读入内存。支持 Markdown、Canvas、Base、TXT、PDF、常见图片、音视频和部分 Office 文件。隐藏目录、插件配置和冲突副本排除在外。
- **同步其他插件（默认开启）**：在「设置 → Baidu Vault Sync」中可开关此项并配置排除插件 ID 列表。同步笔记的同时，会将仓库内其他第三方插件的代码版本（`manifest.json`、`main.js`、`styles.css` 及附属运行资源）、设置文件（`data.json`）与启停状态同步到同一云端仓库。
  - 本插件自身（`baidu-vault-sync`）与排除列表中的插件始终不同步，也不会被禁用。
  - 其他端点击「立即同步」或前台增量轮询收到插件更新时，会自动安装新插件并尝试热重载已变更插件；若某插件不支持热重载，会弹出提示建议重启 Obsidian 生效。
  - 桌面端专属插件（`isDesktopOnly: true`）在移动端仅保留文件不启用，且移动端不会反向覆盖桌面端的启用状态。
  - 两端离线修改同一插件的 `data.json` 时，主版本收敛一致，另一分支保留为插件目录下的 `data.sync-conflict-<id>.json`。
  - 在一端卸载已同步的第三方插件后，其他端同步时会先停用并将原插件目录完整备份到 `.trash/baidu-vault-sync-plugins/`，再移除原目录。
  - 注意：若未开启端到端加密，其他插件的 `data.json` 将以明文保存在你的百度网盘中。建议开启端到端加密，或将含敏感密钥的插件目录名加入「排除的插件 ID」。
- 插件运行期间在 Obsidian 删除已同步文件时，会发送删除标记。其他设备将文件移入仓库的 `.trash`。恢复时请将文件移回原路径后同步。插件关闭期间在外部删除的文件可能再次下载。
- **三层同时编辑冲突解决**：
  - **自动三路合并**：当多台设备同时修改同一文本笔记（`.md`/`.txt`/`.base`）的不同段落/行时，插件会沿版本树查找共同祖先（LCA）并自动完成三路合并，同时发布 `bvm1-` 合并边使其他离线设备直接收敛，**零冲突副本**。第三方插件的 `data.json` 若修改的是不同配置键，也会自动进行 JSON 键级三路合并。
  - **编辑器内无感增量融合**：正在打字且尚未落盘时若收到另一端对不同段落的修改，插件会以最小行级补丁将远端内容无缝缝合进编辑器，不打断输入、不跳光标、不丢未保存文字。
  - **同行真冲突可视化对比解决**：仅当两端修改了同一行重叠文字时触发；默认保留安全冲突副本并登记到「设置页 / 命令面板 → 解决同步冲突」，支持在可视化高亮对比弹窗中逐块选择「保留左侧 / 保留右侧 / 两者都保留」并一键保存同步、自动清理冲突副本（也可在设置中切换为行内 `<<<<<<< / ======= / >>>>>>>` 标记模式）。图片、PDF 等二进制文件仍沿用 `.sync-conflict-` 副本兜底保护。
- 网盘应用目录里以 `obs1-`（明文）或 `bve1-`（端到端加密）开头的文件保存笔记与附件版本及删除标记，`bvs3-`（明文）或 `bve3-`（端到端加密）开头的文件保存第三方插件版本、设置与启停状态，`bvm1-` 文件记录自动或手动合并后的 DAG 合并边，`bvs1-` 文件登记仓库编号和名称，`bvs2-` 文件标记加密配置、回收站或停用状态。历史版本持续占用网盘空间，云端仓库管理会一并统计和清理。手动改名或删除单个版本可能破坏版本链。

## 账号、网络和隐私

插件免费使用，需要百度账号和自有的网盘开放平台应用。百度的开发者资格、访问权限、容量和调用限制由百度决定。本项目独立开发，与百度和 Obsidian 官方无隶属关系。

设备码、授权和续期请求发送到 `openapi.baidu.com`。账号身份核对、目录、版本上传和下载请求使用 `pan.baidu.com`、百度返回的 PCS 上传服务器及百度下载链接。应用凭证用于百度 OAuth。同步文件及路径通过 HTTPS 发往用户授权的百度网盘。插件没有开发者中转服务器或遥测服务。

应用密钥和令牌保存在当前设备的 Obsidian 仓库本地存储中，未额外加密。同一存储环境中的仓库仅共享用于防止重复绑定的随机标识和绑定摘要。同步状态记录保存在插件的 `data.json` 中。请勿把本地配置、密钥或带令牌的完整网址放入公开仓库或问题报告。可点击「清除本机授权」移除本机凭证，并在百度账号授权管理中撤销授权。

## English

Connect each local vault to an independent cloud vault under one Baidu Netdisk account and application. Use a separate empty local vault for each existing cloud ID. Upgrades from 0.5.0 and earlier pause legacy bindings for review. If multiple vaults already share a history, keep sync paused, back up all devices, and separate verified copies into fresh vaults with distinct new cloud IDs. Only open vaults with the plugin enabled can sync. The settings UI is in Chinese. An encrypted QR code can transfer application credentials to another device, which still needs its own Baidu authorization. Keep the QR and the pairing key separate. Test with a separate vault first. Deletions propagate to the other vaults' local trash. Resolve divergent edits using the local conflict copies.

Update all devices, verify backups and unlink the target on every device before managing a cloud vault. The plugin trash retains history and supports restoration. Deletion from Netdisk removes the cloud history in batches, leaving a small retired ID marker and preserving local notes. This action cannot be undone in the plugin. Older devices may re-upload files.

This free integration requires a Baidu account and developer application. It connects directly to Baidu OAuth and Netdisk services. File contents and paths are uploaded over HTTPS without end-to-end encryption. Credentials are stored in device-local Obsidian storage without additional encryption. There is no developer relay or telemetry. Version files accumulate in your Netdisk quota.

## Build and verification

Use Node.js 22 or later. Run `npm ci`, then `npm test` to build the browser bundle and exercise it with simulated Obsidian vaults and a mock Baidu API. The tests cover incremental checks, conflicting edits, deletion, moves, multipart transfer retries, authorization, same-name vault isolation, migration retries, encrypted pairing, cloud trash, restore and interrupted batch deletion. Real-device and live Baidu testing of this release is pending.

## License

[MIT](LICENSE). The bundle includes [js-md5](https://github.com/emn178/js-md5) and [qr](https://github.com/paulmillr/qr) under their [MIT licenses](THIRD-PARTY-NOTICES.txt).
