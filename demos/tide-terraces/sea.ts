import * as T from "three";
export function seascape(scene) {
  let sky = new T.Mesh(
    new T.SphereGeometry(135, 72, 48),
    new T.ShaderMaterial({
      side: T.BackSide,
      depthWrite: false,
      uniforms: {},
      vertexShader: `varying vec3 D;void main(){D=position;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
      fragmentShader: `varying vec3 D;float h(vec2 p){return fract(sin(dot(p,vec2(117.1,273.3)))*43758.5453);}float n(vec2 p){vec2 f=fract(p),i=floor(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+1.),f.x),f.y);}void main(){vec3 d=normalize(D);float a=max(d.y,0.);vec3 c=mix(vec3(.095,.19,.235),vec3(.010,.023,.058),smoothstep(.0,.47,a));vec2 p=vec2(atan(d.x,-d.z)*3.5,d.y*13.);float cloud=n(p*3.)*.58+n(p*8.)*.28+n(p*18.)*.14;c+=vec3(.08,.08,.09)*smoothstep(.45,.78,cloud)*(1.-smoothstep(.18,.72,a));vec3 m=normalize(vec3(.29,.034,-1.));float dist=length(m-d);c+=vec3(.34,.26,.16)*exp(-dist*29.);c=mix(c,vec3(1.,.92,.73),1.-smoothstep(.013,.014,dist));vec2 st=p*vec2(44,12);float star=step(.984,h(floor(st)))*(1.-smoothstep(.02,.15,length(fract(st)-.5)));c+=vec3(.75)*star*smoothstep(.01,.10,d.y);gl_FragColor=vec4(c,1.);}`,
    }),
  );
  scene.add(sky);
  let surf = new T.Mesh(
    new T.PlaneGeometry(220, 220),
    new T.ShaderMaterial({
      uniforms: { tm: { value: 0 }, tide: { value: 0 }, wide: { value: 1 } },
      vertexShader: `varying vec3 P;void main(){vec4 v=modelMatrix*vec4(position,1.);P=v.xyz;gl_Position=projectionMatrix*viewMatrix*v;}`,
      fragmentShader: `varying vec3 P;uniform float tm;uniform float tide;uniform float wide;float h(vec2 p){return fract(sin(dot(p,vec2(51.7,131.9)))*41573.3);}float n(vec2 p){vec2 f=fract(p),i=floor(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+1.),f.x),f.y);}void main(){vec2 p=P.xz;float a=atan(p.y/6.05,p.x/10.45);float coast=1.+.060*sin(3.*a+.35)+.055*cos(5.*a)+.03*sin(8.*a+.8);float d=length(p/vec2(10.45,6.05))/coast;float shore=exp(-max(0.,d-.93)*4.);float w=sin(p.y*3.3+sin(p.x*.7+tm*.3)+tm*.90)+.39*sin(p.x*1.8+p.y*7.-tm*1.7)+.25*sin(p.x*3.1-p.y*11.+tm*.8);vec3 c=mix(vec3(.019,.105,.16),vec3(.075,.39,.41),shore)*(1.+w*.052);float spec=pow(clamp(w/1.5,0.,1.),8.)*n(p*2.7+tm*.06);float mx=(p.x-7.+p.y*.19)/(1.7+abs(p.y)*.042);float moon=exp(-mx*mx)*smoothstep(0.,15.,-p.y);c+=spec*(vec3(.21,.39,.39)*.43+moon*vec3(.9,.81,.56));float foam=1.-smoothstep(.002,.015,abs(d-.969-sin(a*26.+tm*.8)*.009-sin(a*6.-tm)*.009));float lace=n(p*4.3+vec2(tm*.18,0.));c+=vec3(.36,.50,.46)*foam*smoothstep(.22,.78,lace);float edge=1.-smoothstep(.0,.012,abs(d-1.019-.012*sin(a*11.+tm*.6)));c+=edge*lace*vec3(.09,.21,.20);float lamp=exp(-length((p-vec2(8.7,2.4))*vec2(.95,.51)));c+=lamp*vec3(1.,.51,.13)*spec*2.;float vy=(p.y-5.42-(1.-tide)*2.9+.15*w)/.18;float vx=(p.x+3.)/4.5;float crest=exp(-vy*vy-vx*vx);c+=vec3(.62,.78,.79)*crest*tide;
// Far side of the water carries a painted horizon so the moon stays
// visible from the high deck camera, not only at water level.
float farSea=-p.y;float altitude=1.-13.5/max(farSea,1.);
float skyMix=smoothstep(-.02,.015,altitude);float sx=p.x/(farSea+18.);
if(farSea>12.&&wide>.5){vec3 night=mix(vec3(.063,.18,.23),vec3(.007,.024,.069),smoothstep(.01,.48,altitude));vec2 star=vec2(sx*150.,altitude*64.);night+=step(.98,h(floor(star)))*(1.-smoothstep(.01,.155,length(fract(star)-.5)))*.61;
float md=length(vec2((sx-.303)*2.43,altitude-.237));night+=vec3(.25,.25,.17)*exp(-md*18.)+vec3(.98,.91,.71)*(1.-smoothstep(.029,.034,md));float hills=.069*pow(.5+.5*sin(36.*sx+sin(sx*55.)),3.)+.022*n(vec2(sx*110.,.9));if(altitude<hills)night=vec3(.025,.078,.088);c=mix(c,night,skyMix);}
 gl_FragColor=vec4(c,1.);}`,
    }),
  );
  surf.rotation.x = -Math.PI / 2;
  surf.position.y = 0.005;
  scene.add(surf);
  for (let i = 0; i < 7; i++) {
    let g = new T.IcosahedronGeometry(1, 3),
      v = g.attributes.position;
    for (let j = 0; j < v.count; j++) {
      let x = v.getX(j),
        y = v.getY(j),
        z = v.getZ(j);
      v.setY(j, y * (0.91 + 0.15 * Math.sin(x * 7 + z * 11)));
    }
    g.computeVertexNormals();
    let o = new T.Mesh(
      g,
      new T.MeshBasicMaterial({ color: [0x1b3945, 0x203b47, 0x24414c][i % 3] }),
    );
    o.position.set(-100 + i * 31, -0.62, -52 - (i % 3) * 8);
    o.scale.set(7 + (i % 3) * 3, 1.4 + (i % 3) * 0.75, 4);
    scene.add(o);
  }
  return surf.material.uniforms;
}
