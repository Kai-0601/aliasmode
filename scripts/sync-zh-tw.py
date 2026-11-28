"""Fill web/locales/zh-TW.json with the keys it lacks, from the Simplified Chinese catalog.

    python scripts/sync-zh-tw.py            add missing keys (needs `pip install opencc`)
    python scripts/sync-zh-tw.py --check    fail when zh-TW lacks a zh-CN key or a placeholder differs

Existing zh-TW values are never overwritten, so hand-written Taiwan wording survives an
upstream sync. New keys are converted with OpenCC (s2twp) and then moved to Taiwan usage
with the term table below. Run `bun run i18n:locales` afterwards when the file is new.
"""
import json
import re
import sys
from pathlib import Path

LOCALES = Path(__file__).resolve().parents[1] / "web" / "locales"
PLACEHOLDER = re.compile(r"\{\{?\w+\}?\}")

# Applied in order after OpenCC; longer phrases come before the words they contain.
TERMS = [
    ("有云端", "有雲端"), ("“", "「"), ("”", "」"),
    ("稽核透過", "審核通過"), ("稽核", "審核"),
    ("訪問金鑰", "存取金鑰"), ("訪問許可權", "存取權限"), ("許可權", "權限"), ("訪問", "存取"),
    ("到賬", "入帳"), ("賬", "帳"),
    ("本地", "本機"), ("回收站", "資源回收筒"), ("充值", "儲值"), ("續費", "續訂"), ("郵箱", "電子信箱"),
    ("配置檔案", "環境"), ("配置", "設定"),
    ("當前", "目前"), ("重啟", "重新啟動"),
    ("返回了", "傳回了"), ("返回的", "傳回的"), ("響應", "回應"),
    ("用銀行卡支付", "以信用卡付款"), ("銀行卡", "信用卡"), ("支付", "付款"),
    ("退出登入", "登出"), ("退出", "結束"),
    ("自定義", "自訂"), ("客戶端", "用戶端"), ("禁用", "停用"), ("高階", "進階"), ("憑據", "認證資料"),
    ("聯結器", "連接器"), ("重置", "重設"), ("詳情", "詳細資料"), ("前臺", "前景"), ("後臺", "背景"),
    ("共享", "共用"), ("托盤", "系統匣"), ("令牌", "權杖"), ("域名", "網域"), ("工具欄", "工具列"),
    ("二維碼", "QR Code"), ("計劃", "排程"), ("會話", "工作階段"), ("恢復", "還原"), ("選中", "選取"),
    ("分組", "群組"), ("列表", "清單"), ("獲取", "取得"), ("分配", "指派"), ("條目", "項目"),
    ("彙報", "回報"), ("所有者", "擁有者"), ("更改", "變更"), ("檢測到", "偵測到"), ("檢測", "檢查"),
    ("新建", "新增"), ("構建", "建置"), ("擴充套件", "擴充功能"), ("身份", "身分"),
    ("正在應用", "正在套用"), ("以應用", "以套用"), ("應用 {count} 項", "套用 {count} 項"), ("應用中…", "套用中…"),
    ("應用前", "套用前"), ("應用後", "套用後"), ("應用空選擇", "套用空選擇"), ("應用群組預設", "套用群組預設"),
    ("應用店", "線上應用程式商店"), ("移動端", "行動裝置"), ("標籤頁", "分頁"),
    ("釋出", "發布"), ("定製", "自訂"), ("核查", "查核"), ("併發瀏覽器", "同時執行的瀏覽器"), ("幣種", "幣別"),
    ("分割槽", "區段"), ("帖子", "貼文"), ("收件箱", "收件匣"), ("不可達", "無法連線"), ("電子信箱地址", "電子信箱"), ("地址", "位址"),
    ("匹配", "比對"), ("無法撤銷", "無法復原"),
    ("即時開通", "立即啟用"), ("未找到此專案", "找不到此項目"), ("發訊息", "傳送訊息"),
    ("並應用", "並套用"), ("可應用", "可套用"), ("應用於", "套用於"), ("應用程式", "\0"), ("應用", "應用程式"), ("\0", "應用程式"),
    ("臺", "台"),
]


def placeholders(text):
    return sorted(PLACEHOLDER.findall(text))


def main():
    check = "--check" in sys.argv
    source = json.loads((LOCALES / "zh-CN.json").read_text(encoding="utf-8"))
    path = LOCALES / "zh-TW.json"
    catalog = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    missing = [key for key in source if key not in catalog]
    broken = [key for key, value in catalog.items() if not key.startswith("language.") and placeholders(value) != placeholders(key)]
    if check:
        for key in missing:
            print("missing:", key)
        for key in broken:
            print("placeholders differ:", key)
        sys.exit(1 if missing or broken else 0)
    if missing:
        from opencc import OpenCC
        convert = OpenCC("s2twp").convert
        for key in missing:
            value = convert(source[key])
            for before, after in TERMS:
                value = value.replace(before, after)
            if not key.startswith("language."):
                assert placeholders(value) == placeholders(key), key
            catalog[key] = value
    catalog["language.label"] = "語言"
    catalog["language.nativeName"] = "繁體中文（台灣）"
    path.write_text(json.dumps(catalog, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    print(f"{len(catalog)} translations, {len(missing)} added")
    if broken:
        print("placeholders differ:", *broken, sep="\n  ")
        sys.exit(1)


if __name__ == "__main__":
    main()
