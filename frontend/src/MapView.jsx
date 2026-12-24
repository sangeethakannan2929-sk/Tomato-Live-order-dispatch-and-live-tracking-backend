import {useEffect,useRef,useState} from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

const marker=(label,color)=>L.divIcon({className:'custom-map-marker',html:'<div style="background:'+color+'">'+label+'</div>',iconSize:[36,36],iconAnchor:[18,18]});
export default function MapView({pickup,dropoff,rider,orderId}){
  const element=useRef(null),map=useRef(null),layer=useRef(null),lastId=useRef(null),[tilesUnavailable,setTilesUnavailable]=useState(false);
  useEffect(()=>{
    map.current=L.map(element.current,{scrollWheelZoom:false,zoomControl:true,zoomAnimation:false,fadeAnimation:false,markerZoomAnimation:false}).setView([13.0067,80.2206],13);
    const tiles=L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{
      attribution:'&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
      maxZoom:19,referrerPolicy:'strict-origin-when-cross-origin'
    });
    tiles.on('tileerror',()=>setTilesUnavailable(true));
    tiles.on('tileload',()=>setTilesUnavailable(false));
    tiles.addTo(map.current);
    layer.current=L.layerGroup().addTo(map.current);
    return()=>{if(map.current){map.current.stop();map.current.remove();}map.current=null;layer.current=null;};
  },[]);
  useEffect(()=>{
    if(!map.current||!layer.current)return;
    layer.current.clearLayers();
    const points=[];
    if(pickup){const p=[pickup.lat,pickup.lng];points.push(p);L.marker(p,{icon:marker('P','#e45044')}).addTo(layer.current).bindTooltip('Restaurant');}
    if(dropoff){const p=[dropoff.lat,dropoff.lng];points.push(p);L.marker(p,{icon:marker('D','#237a62')}).addTo(layer.current).bindTooltip('Delivery address');}
    if(rider){const p=[rider.lat,rider.lng];points.push(p);L.marker(p,{icon:marker('R','#2765c7'),zIndexOffset:1000}).addTo(layer.current).bindTooltip(rider.online===false?'Rider (last seen)':'Rider');}
    if(points.length>1)L.polyline(rider&&dropoff?[[rider.lat,rider.lng],[dropoff.lat,dropoff.lng]]:points.slice(0,2),{color:'#e45044',weight:3,dashArray:'7 7',opacity:.8}).addTo(layer.current);
    if(orderId!==lastId.current&&points.length){map.current.fitBounds(points,{padding:[42,42],maxZoom:15,animate:false});lastId.current=orderId;}
  },[pickup,dropoff,rider,orderId]);
  return <div className="map-wrap"><div ref={element} className="map"/>{tilesUnavailable&&<div className="map-tile-warning" role="status">Map tiles are unavailable. Location markers are still shown; try again later.</div>}<div className="map-legend"><span><b className="dot coral"/> Pickup</span><span><b className="dot blue"/> Rider</span><span><b className="dot green"/> Drop-off</span><small>Dashed line is an estimate, not a road route.</small></div></div>;
}
