/**
 * Copies the site into `dist/` for a build, leaving out what is not part of the site. The pages stay where
 * the person keeps them; the copy is what `mark-build` stamps as the live site, so the files they edit
 * never carry the production marker.
 */
export const SITE_BUILD_SCRIPT =
  `node -e "const fs=require('fs');` +
  `const skip=new Set(['node_modules','dist','package.json','package-lock.json','patchstack']);` +
  `fs.rmSync('dist',{recursive:true,force:true});fs.mkdirSync('dist');` +
  `for(const f of fs.readdirSync('.'))if(!skip.has(f)&&!f.startsWith('.'))fs.cpSync(f,'dist/'+f,{recursive:true})"`;
