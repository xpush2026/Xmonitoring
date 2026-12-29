# Отправка текста из stdin в Telegram. Токен и чат (один или несколько через запятую) берутся из переменных окружения TG_TOKEN и TG_CHAT (в репозитории их нет).
import sys,os,json,urllib.request,urllib.parse
tok,chat=os.environ["TG_TOKEN"],os.environ["TG_CHAT"]
text=sys.stdin.read().strip();parts=[];buf=""
for para in text.split("\n\n"):
    if len(buf)+len(para)+2>3900:parts.append(buf);buf=""
    buf=(buf+"\n\n"+para) if buf else para
parts.append(buf)
for c in [x.strip() for x in chat.split(",") if x.strip()]:
    for p in parts:
        d=urllib.parse.urlencode({"chat_id":c,"text":p,"disable_web_page_preview":"true"}).encode()
        try: print(c,json.load(urllib.request.urlopen("https://api.telegram.org/bot"+tok+"/sendMessage",d,timeout=20))["ok"])
        except Exception as e: print(c,"error",e)
