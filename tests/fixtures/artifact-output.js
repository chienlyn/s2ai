// Shared model-free output producer for Pi/OpenCode/stdio integration tests.
const fs=require('node:fs'),path=require('node:path'),zlib=require('node:zlib');
module.exports=function output(trigger){
  if(!trigger.includes('artifact-fixture'))return;
  fs.mkdirSync('reports',{recursive:true});fs.mkdirSync('images',{recursive:true});
  const width=960,height=420,pixels=Buffer.alloc(height*(width*3+1),255);
  for(let y=0;y<height;y++){
    pixels[y*(width*3+1)]=0;
    for(let x=0;x<width;x++){
      const bar=x>=105&&x<285&&y>195 || x>=390&&x<570&&y>90 || x>=675&&x<855&&y>144;
      if(bar){const i=y*(width*3+1)+1+x*3;pixels[i]=82;pixels[i+1]=101;pixels[i+2]=173;}
    }
  }
  function chunk(name,data){
    const type=Buffer.from(name),bytes=Buffer.concat([type,data]);let crc=0xffffffff;
    for(const byte of bytes){crc^=byte;for(let b=0;b<8;b++)crc=crc&1?(crc>>>1)^0xedb88320:crc>>>1;}
    const result=Buffer.alloc(data.length+12);result.writeUInt32BE(data.length);bytes.copy(result,4);result.writeUInt32BE((crc^0xffffffff)>>>0,result.length-4);return result;
  }
  const header=Buffer.alloc(13);header.writeUInt32BE(width);header.writeUInt32BE(height,4);header[8]=8;header[9]=2;
  fs.writeFileSync(path.join('images','chart.png'),Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',zlib.deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]));
  fs.writeFileSync(path.join('reports','研究笔记.md'),'# 研究产物\n\n**核查结果**：文件已生成，可回到聊天继续讨论。\n\n| 指标 | 结果 |\n| --- | --- |\n| 版本 | '+(trigger.includes('update')?'2':'1')+' |\n| 来源 | 本地协议夹具 |\n\n![对比图](../images/chart.png)\n\n```js\nconst status = "verified";\n```\n\n<img src=x onerror="window.artifactInjected=true">\n');
};
