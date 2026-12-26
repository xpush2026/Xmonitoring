# Отправка текста из stdin в Telegram. Токен и чат берутся из переменных окружения TG_TOKEN и TG_CHAT (в репозитории их нет).
import sys,os,json,urllib.request,urllib.parse
tok,chat=os.environ["TG_TOKEN"],os.environ["TG_CHAT"]
text=sys.stdin.read().strip();parts=[];buf=""
for para in text.split("\n\n"):
    if len(buf)+len(para)+2>3900:parts.append(buf);buf=""
    buf=(buf+"\n\n"+para) if buf else para
parts.append(buf)
for p in parts:
    d=urllib.parse.urlencode({"chat_id":chat,"text":p,"disable_web_page_preview":"true"}).encode()
    print(json.load(urllib.request.urlopen("https://api.telegram.org/bot"+tok+"/sendMessage",d,timeout=20))["ok"])
