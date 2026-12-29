# KT 面板里内联库的许可原文

有些库只在别的包的预构建文件里，本机没有装，原文放在这里，每个 `名字@版本` 一个文件夹。
`scripts/build-kt-panel-licenses.mjs` 生成 `THIRD_PARTY_KT_PANEL.txt` 时从这里读（只认同名同版本），
所以重新生成不用联网。

各文件夹里的 `package.json` 和许可、声明文件原样来自 npm 官网（`registry.npmjs.org`）的同版本包，
取于 2026-12-26。下载包按登记的 `dist.integrity` 核对过；只取了这些文字文件，没有安装或运行任何东西。

| 包                                        | `dist.integrity`                                                                                  |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `chevrotain-allstar@0.5.0`                | `sha512-KV7jVd28Qp4Kg9Ovhwlx5vyucoQxqxB22DLpxqRR2YDsHUHirr/NHAHx5bYk+bhJCD88xrLvOrfjlrrZRVa2Mg==` |
| `langium@4.4.0`                           | `sha512-VFIFtohpsmJeQ+LkaeuUNtyvkklecklI0FSLxFS8JfiGABE9XCpUJwYUNnLk6C2aOyk0w99tNlvd0pmbJ2AW/w==` |
| `vscode-jsonrpc@9.0.3`                    | `sha512-qETYf9PCl1lVfwR+oBmMfc4vP2nqLNA35ABxorw3j06+xlKRgDVxbLgKm4Y/xPL0YWdeDjLoI4ImICIT3nB0zQ==` |
| `vscode-languageserver-protocol@3.18.4`   | `sha512-CCXbyr99dafRJzJH/0Ryk7ly5T8XPmSR0//OuF2w4m+9JiOin7zcAT5iET8GRE7Z9taFBejb3GbM0a0mbjdbrg==` |
| `vscode-languageserver-textdocument@1.0.15` | `sha512-Gsfr9S8LU3S6885cS+NaleasJ0n3V5y/SOTqHCifQiXWFw3G9w9/YItDfwHrlCz+dSZWWZ8ilYVMcJe7Sz7Sxw==` |
| `vscode-languageserver-types@3.18.4`      | `sha512-nQsacoiijvl0fRf2q28uFDrAVwRhdCa3QveiF7/CX0r18mLR5FU/1WskSsCKOjmEbtteKUnY8x8Yzxop+k0zwg==` |

换插件版本后，清单里又出现“本机没找到许可原文”的库时，按同样的办法在这里补。
