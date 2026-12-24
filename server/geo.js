const radians = n => n*Math.PI/180;
export function distanceKm(a,b) {
  const dLat=radians(b.lat-a.lat),dLng=radians(b.lng-a.lng);
  const h=Math.sin(dLat/2)**2+Math.cos(radians(a.lat))*Math.cos(radians(b.lat))*Math.sin(dLng/2)**2;
  return 6371*2*Math.asin(Math.sqrt(Math.min(1,Math.max(0,h))));
}
export async function updateLocation(db,id,{lat,lng},now=Date.now()){
  const updated=await db.run(
    'UPDATE riders SET lat=$1,lng=$2,last_seen=$3 WHERE id=$4 RETURNING id',
    lat,lng,now,id
  );
  return updated.changes>0;
}
export async function nearbyRiders(db,point,radius,now,offlineMs){
  const arc=radius/6371;
  const latDelta=arc*180/Math.PI;
  const cos=Math.cos(radians(point.lat));
  const lngDelta=cos<=0||Math.abs(point.lat)+latDelta>=90?180:Math.asin(Math.min(1,Math.sin(arc)/cos))*180/Math.PI;
  const south=Math.max(-90,point.lat-latDelta),north=Math.min(90,point.lat+latDelta);
  // When a bounding interval crosses the date line, query all longitudes then
  // use exact Haversine filtering; normal city lookups use both spatial axes.
  const allLng=point.lng-lngDelta< -180||point.lng+lngDelta>180;
  const west=allLng?-180:point.lng-lngDelta,east=allLng?180:point.lng+lngDelta;
  const longitudeFilter=allLng?'':' AND lng BETWEEN $3 AND $4';
  const params=allLng?[south,north,now-offlineMs]:[south,north,west,east,now-offlineMs];
  const onlineIndex=allLng?'$3':'$5';
  return (await db.all(`SELECT * FROM riders
    WHERE lat BETWEEN $1 AND $2${longitudeFilter} AND last_seen>${onlineIndex}`,
    ...params))
    .map(r=>({...r,distance:distanceKm(point,r)})).filter(r=>r.distance<=radius)
    .sort((a,b)=>a.distance-b.distance||a.id.localeCompare(b.id));
}
export async function riderLoad(db,id,now){
  const active=(await db.get("SELECT COUNT(*) n FROM orders WHERE rider_id=$1 AND status IN ('READY','PICKED_UP')",id)).n;
  const pending=(await db.get("SELECT COUNT(*) n FROM offers WHERE rider_id=$1 AND status='PENDING' AND expires_at>$2",id,now)).n;
  return {active,pending,total:active+pending};
}
