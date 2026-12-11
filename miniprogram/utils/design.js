const m=require('./member');const {headerMetrics}=require('./layout');const {grant}=require('./privacy');
function init(p,title){p.setData({...headerMetrics(),title});wx.setNavigationBarTitle({title});}
function back(){wx.navigateBack({fail:()=>wx.switchTab({url:'/pages/home/index'})});}
function link(e){require('./design-routes').open(e.currentTarget.dataset.url);}
function notice(title,content){wx.showModal({title,content,showCancel:false});}
function pickImage(label){return grant(wx,'请先阅读并同意《小程序用户隐私保护指引》，再选择图片').then(()=>new Promise((resolve,reject)=>wx.chooseMedia({count:1,mediaType:['image'],sourceType:['album','camera'],success:r=>{const f=r.tempFiles[0];wx.getFileSystemManager().readFile({filePath:f.tempFilePath,encoding:'base64',success:s=>m.api.request('member/upload','POST',{base64:s.data,name:label},true).then(row=>resolve({...row,label,path:f.tempFilePath})).catch(reject),fail:reject});},fail:reject})));}
function media(id){return m.api.login().then(token=>new Promise((resolve,reject)=>wx.downloadFile({url:m.api.baseUrl+'/api/member/media/'+encodeURIComponent(id),header:{Authorization:'Bearer '+token},success:r=>r.statusCode===200?resolve(r.tempFilePath):reject(new Error('图片读取失败')),fail:reject})));}
module.exports={init,back,link,notice,pickImage,media};
