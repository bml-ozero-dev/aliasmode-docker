"""Keep desktop-app links from launching extra browsers in owned remote homes."""
from pathlib import Path
import configparser,os

def configure(home,uid):
 home=Path(home)
 if home.parent!=Path('/home') or not home.name.startswith('ar-'):raise ValueError('非远程账号目录')
 apps=home/'.local/share/applications';apps.mkdir(parents=True,exist_ok=True)
 desktop=apps/'account-remote-no-external.desktop'
 desktop.write_text('[Desktop Entry]\nType=Application\nName=Remote application link handler\nExec=/usr/bin/true\nNoDisplay=true\nMimeType=x-scheme-handler/bitbrowser;x-scheme-handler/douyin;x-scheme-handler/snssdk1128;\n')
 config=home/'.config';config.mkdir(exist_ok=True)
 file=config/'mimeapps.list';parser=configparser.ConfigParser(interpolation=None);parser.optionxform=str
 if file.exists():parser.read(file)
 if not parser.has_section('Default Applications'):parser.add_section('Default Applications')
 for scheme in ['bitbrowser','douyin','snssdk1128']:parser.set('Default Applications','x-scheme-handler/'+scheme,desktop.name)
 with file.open('w') as output:parser.write(output,space_around_delimiters=False)
 for p in [home/'.local',home/'.local/share',apps,desktop,config,file]:os.chown(p,uid,-1)
