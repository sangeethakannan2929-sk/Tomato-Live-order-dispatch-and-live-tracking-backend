const radians = n => n*Math.PI/180;
export function distanceKm(a,b) {
  const dLat=radians(b.lat-a.lat),dLng=radians(b.lng-a.lng);
  const h=Math.sin(dLat/2)**2+Math.cos(radians(a.lat))*Math.cos(radians(b.lat))*Math.sin(dLng/2)**2;
  return 6371*2*Math.asin(Math.sqrt(Math.min(1,Math.max(0,h))));
}
export function updateLocation(db,id,{lat,lng},now=Date.now()){
  db.run('UPDATE riders SET lat=?,lng=?,last_seen=? WHERE id=?',lat,lng,now,id);
  const rider=db.get('SELECT rid FROM riders WHERE id=?',id);
  if(!rider)return false;
  db.run('INSERT OR REPLACE INTO rider_geo VALUES(?,?,?,?,?)',rider.rid,lat,lat,lng,lng);
  return true;
}
export function nearbyRiders(db,point,radius,now,offlineMs){
  const arc=radius/6371;
  const latDelta=arc*180/Math.PI;
  const cos=Math.cos(radians(point.lat));
  const lngDelta=cos<=0||Math.abs(point.lat)+latDelta>=90?180:Math.asin(Math.min(1,Math.sin(arc)/cos))*180/Math.PI;
  const south=Math.max(-90,point.lat-latDelta),north=Math.min(90,point.lat+latDelta);
  // When a bounding interval crosses the date line, query all longitudes then
  // use exact Haversine filtering; normal city lookups use both spatial axes.
  const allLng=point.lng-lngDelta< -180||point.lng+lngDelta>180;
  const west=allLng?-180:point.lng-lngDelta,east=allLng?180:point.lng+lngDelta;
  return db.all(`SELECT r.* FROM rider_geo g JOIN riders r ON r.rid=g.rid
    WHERE g.max_lat>=? AND g.min_lat<=? AND g.max_lng>=? AND g.min_lng<=? AND r.last_seen>?`,
    south,north,west,east,now-offlineMs)
    .map(r=>({...r,distance:distanceKm(point,r)})).filter(r=>r.distance<=radius)
    .sort((a,b)=>a.distance-b.distance||a.id.localeCompare(b.id));
}
export function riderLoad(db,id,now){
  const active=db.get("SELECT COUNT(*) n FROM orders WHERE rider_id=? AND status IN ('READY','PICKED_UP')",id).n;
  const pending=db.get("SELECT COUNT(*) n FROM offers WHERE rider_id=? AND status='PENDING' AND expires_at>?",id,now).n;
  return {active,pending,total:active+pending};
}
