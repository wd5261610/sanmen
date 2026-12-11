const m = require('../../utils/member');
const d = require('../../utils/design');
const sections = require('../../data/contract');
Page({
  data: { title:'合同签署',statusBarHeight:24,navigationHeight:44,sections,company:'',unavailable:false,name:'',identity:'',address:'',phone:'',agreed:false,signature:false,signing:false,attachments:[],rows:[],loading:false,saving:false,error:'' },
  onLoad() {
    d.init(this,'合同签署');
    this.requestId=m.requestId();
    // 合同正文已下线：没有正文就只显示「暂未开放」，不渲染协议与签署表单
    this.contractUnavailable=!(Array.isArray(sections)&&sections.length);
    if(this.contractUnavailable)this.setData({unavailable:true});
  },
  onShow() {
    if(this.contractUnavailable)return;
    m.load(this,'member/requests',true,rows=>this.setData({rows:rows.filter(r=>r.type==='contract').map(m.row)}));
  },
  onBack:d.back,
  onRetry() { this.onShow(); },
  onField:m.field,
  onAgree() { this.setData({agreed:!this.data.agreed}); },
  onUpload(event) {
    if(this.data.saving)return;
    const label=event.currentTarget.dataset.label;
    this.setData({saving:true,error:''});
    d.pickImage(label).then(row=>this.setData({attachments:this.data.attachments.filter(a=>a.label!==label).concat(row)}))
      .catch(error=>this.setData({error:error.errMsg||error.message||'上传失败'})).finally(()=>this.setData({saving:false}));
  },
  onSign() {
    if(this.data.saving)return;
    this.points=[];
    this.setData({signing:true,error:''},()=>{
      this.context=wx.createCanvasContext('signature',this);
      this.context.setStrokeStyle('#292929');this.context.setLineWidth(3);
    });
  },
  onStart(event) { if(!this.context||this.data.saving)return;const point=event.touches[0];this.context.beginPath();this.context.moveTo(point.x,point.y);this.points.push(point); },
  onMove(event) { if(!this.context||this.data.saving)return;const point=event.touches[0];this.context.lineTo(point.x,point.y);this.context.stroke();this.context.draw(true);this.points.push(point); },
  onClear() {
    if(this.data.saving)return;
    if(this.data.signing){this.context?.clearRect(0,0,1000,1000);this.context?.draw();this.points=[];}
    else this.setData({signature:false,signaturePath:'',attachments:this.data.attachments.filter(a=>a.label!=='手写签名')});
  },
  onCancelSign() { if(!this.data.saving)this.setData({signing:false}); },
  onSaveSign() {
    if(this.data.saving)return;
    if(!this.points||this.points.length<3){wx.showToast({title:'请先在签名区域书写',icon:'none'});return;}
    this.setData({saving:true});
    new Promise((resolve,reject)=>wx.canvasToTempFilePath({canvasId:'signature',success:resolve,fail:reject},this))
      .then(row=>new Promise((resolve,reject)=>wx.getFileSystemManager().readFile({filePath:row.tempFilePath,encoding:'base64',success:file=>resolve({path:row.tempFilePath,base64:file.data}),fail:reject})))
      .then(file=>m.api.request('member/upload','POST',{base64:file.base64,name:'手写签名'},true).then(row=>({...row,path:file.path,label:'手写签名'})))
      .then(row=>this.setData({signature:true,signing:false,signaturePath:row.path,attachments:this.data.attachments.filter(a=>a.label!=='手写签名').concat(row)}))
      .catch(error=>this.setData({error:error.errMsg||error.message||'签名保存失败'})).finally(()=>this.setData({saving:false}));
  },
  onSubmit() {
    if(!this.data.agreed||!this.data.signature||!this.data.name||!this.data.identity||!this.data.phone){this.setData({error:'请完成身份资料、签名并阅读勾选协议'});return;}
    const {name,identity,address,phone}=this.data;
    m.save(this,'member/requests','POST',{type:'contract',contact:phone,content:'消费商承诺协议 · 本地资料登记，姓名：'+name,details:{fields:{name,identity,address,phone},attachments:this.data.attachments.map(a=>({id:a.id,label:a.label}))},requestId:this.requestId},()=>{
      this.requestId=m.requestId();wx.showToast({title:'资料已提交本地审核',icon:'none'});this.onShow();
    });
  }
});
