const settings = require('./settings.service');
function clamp(v,min,max){return Math.max(min,Math.min(max,v))}
function validPoint(p){return p&&Number.isFinite(Number(p.latitude))&&Number.isFinite(Number(p.longitude))&&Math.abs(Number(p.latitude))<=90&&Math.abs(Number(p.longitude))<=180}
function haversineKm(a,b){
  if(!validPoint(a)||!validPoint(b))return null;
  const rad=x=>x*Math.PI/180,R=6371;
  const lat1=rad(Number(a.latitude)),lat2=rad(Number(b.latitude));
  const dLat=lat2-lat1,dLon=rad(Number(b.longitude)-Number(a.longitude));
  const h=Math.sin(dLat/2)**2+Math.cos(lat1)*Math.cos(lat2)*Math.sin(dLon/2)**2;
  return 2*R*Math.asin(Math.min(1,Math.sqrt(h)));
}
function deliveryDistance(location,c){
  if(!c.deliveryDistanceEnabled||!validPoint(location))return null;
  const restaurant={latitude:Number(c.restaurantLatitude),longitude:Number(c.restaurantLongitude)};
  if(!validPoint(restaurant))return null;
  const straight=haversineKm(restaurant,location); if(straight==null)return null;
  const km=straight*(Number(c.deliveryRoadFactorPercent||100)/100);
  let minutes;
  if(km<=Number(c.deliveryKm1))minutes=Number(c.deliveryMinutes1);
  else if(km<=Number(c.deliveryKm2))minutes=Number(c.deliveryMinutes2);
  else minutes=Number(c.deliveryMinutes3);
  return {km:Number(km.toFixed(2)),straightKm:Number(straight.toFixed(2)),minutes,beyondReferenceRadius:km>Number(c.deliveryReferenceRadiusKm)};
}
function rangeFrom({base,activeOrders,activeItems,historicalMinutes,service,location},cfg){
  const c=cfg.eta;
  const learned=Number.isFinite(historicalMinutes)&&historicalMinutes>0?historicalMinutes:base;
  const load=Math.max(0,activeOrders-1)*c.minutesPerOrder + Math.max(0,activeItems-c.itemsIncluded)*c.minutesPerExtraItem;
  let center=(base*(100-c.historyWeight)+learned*c.historyWeight)/100+load;
  let distance=null;
  if(service==='delivery'){
    distance=deliveryDistance(location,c);
    center+=distance?distance.minutes:c.deliveryExtraMinutes;
  }
  center=clamp(Math.round(center),c.minimumMinutes,c.maximumMinutes);
  const margin=c.rangeMarginMinutes;
  return {min:clamp(center-margin,c.minimumMinutes,c.maximumMinutes),max:clamp(center+margin,c.minimumMinutes,c.maximumMinutes),center,activeOrders,activeItems,historicalMinutes:Number.isFinite(historicalMinutes)?Math.round(historicalMinutes):null,distance,source:(Number.isFinite(historicalMinutes)?'load+history':'load+configured')+(distance?'+distance':'')};
}
async function estimate(db,service='delivery',location=null){
 const cfg=await settings.get();
 if(cfg.eta.enabled===false)return {enabled:false,min:cfg.orders.estimatedMinutes,max:cfg.orders.estimatedMinutes,center:cfg.orders.estimatedMinutes,source:'disabled'};
 const [[load]]=await db.query(`SELECT COUNT(DISTINCT p.id) activeOrders,COALESCE(SUM(pi.cantidad),0) activeItems FROM pedidos p LEFT JOIN pedido_items pi ON pi.pedido_id=p.id WHERE p.estado IN ('abierto','pendiente')`);
 let hist=null;
 try{const [[h]]=await db.query(`SELECT AVG(TIMESTAMPDIFF(MINUTE,p.created_at,s.updated_at)) avg_minutes FROM pedidos p JOIN kds_item_station_state s ON s.pedido_id=p.id WHERE s.ready=TRUE AND s.updated_at>=DATE_SUB(NOW(),INTERVAL ? DAY) AND TIMESTAMPDIFF(MINUTE,p.created_at,s.updated_at) BETWEEN 1 AND ?`,[cfg.eta.historyDays,cfg.eta.maximumMinutes]); hist=h&&h.avg_minutes!=null?Number(h.avg_minutes):null}catch(_e){}
 return {enabled:true,...rangeFrom({base:cfg.orders.estimatedMinutes,activeOrders:Number(load.activeOrders)||0,activeItems:Number(load.activeItems)||0,historicalMinutes:hist,service,location},cfg)};
}
module.exports={estimate,rangeFrom,haversineKm,deliveryDistance};
