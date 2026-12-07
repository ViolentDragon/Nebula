export interface LiveChannel {
  name: string;
  subtitle?: string;
  aliases?: readonly string[];
  urls: readonly [string, ...string[]];
}

// Public HLS entries from the playlists below, checked for decodable video and correct channel branding.
// https://github.com/best-fan/iptv-sources
// https://github.com/peterHchina/iptv
// https://github.com/iptv-org/iptv
// https://github.com/bluefriendCN/set/blob/main/live.txt
// https://github.com/DataShare-duo/IPTV-Source/blob/main/movie_live.txt
// https://github.com/maitel2020/iptv-self-use/blob/main/iptv.txt
// https://github.com/jiandantv/IPTV2026/blob/main/live_lite.txt
export const LIVE_CHANNEL_GROUPS: ReadonlyArray<{ title: string; channels: readonly LiveChannel[] }> = [
  {
    title: "央视",
    channels: [
      {"name": "CCTV-1", "subtitle": "央视综合", "urls": [
        "http://sagrad.org:8181/3m1080p/cctv1.m3u8",
        "http://173.208.234.146/live/cctv1.m3u8",
        "http://222.223.41.27:8888/hls/1/index.m3u8",
      ]},
      {"name": "CCTV-2", "subtitle": "央视财经", "urls": ["http://222.223.41.27:8888/hls/2/index.m3u8"]},
      {"name": "CCTV-4", "subtitle": "央视中文国际", "urls": ["http://222.223.41.27:8888/hls/4/index.m3u8"]},
      {"name": "CCTV-5", "subtitle": "央视体育", "urls": ["http://221.226.51.220:50081/newlive/live/hls/5/live.m3u8", "http://120.238.94.82:9901/tsfile/live/1030_1.m3u8"]},
      {"name": "CCTV-5+", "subtitle": "央视体育赛事", "urls": ["http://219.147.245.238:25480/newlive/live/hls/6/live.m3u8", "http://110.72.84.44:808/hls/14/index.m3u8", "http://222.89.19.132:808/hls/5/index.m3u8"]},
      {"name": "CCTV-6", "subtitle": "央视电影", "urls": ["http://222.89.19.132:808/hls/6/index.m3u8", "http://104.152.209.49:8181/720p/cctv6.m3u8", "http://69.30.245.50/live/cctv6.m3u8"]},
      {"name": "CCTV-8", "subtitle": "央视电视剧", "urls": ["http://222.223.41.27:8888/hls/8/index.m3u8", "http://sagrad.org:8181/3m1080p/cctv8.m3u8"]},
      {"name": "CCTV-10", "subtitle": "央视科教", "urls": ["http://222.223.41.27:8888/hls/10/index.m3u8", "http://120.40.39.246:352/newlive/live/hls/11/live.m3u8"]},
      {"name": "CCTV-13", "subtitle": "央视新闻", "urls": ["http://ali-m-l.cztv.com/channels/lantian/channel21/1080p.m3u8"]},
      {"name": "CCTV-14", "subtitle": "央视少儿", "urls": ["http://222.223.41.27:8888/hls/14/index.m3u8"]},
      {"name": "CCTV-17", "subtitle": "央视农业农村", "urls": ["http://183.129.255.66:8480/hls/18/index.m3u8"]},
    ],
  },
  {
    title: '少儿卡通',
    channels: [
      {
        name: "金鹰卡通",
        urls: [
          "http://101.66.194.151:9901/tsfile/live/1000_1.m3u8?key=txiptv&playlive=0&authid=0",
          "http://101.66.199.201:9901/tsfile/live/1000_1.m3u8?key=txiptv&playlive=0&authid=0",
          "http://183.237.71.182:40000/hls/52/index.m3u8",
        ],
      },
      {
        name: "哈哈炫动",
        subtitle: "原炫动卡通",
        aliases: ["炫酷卡通", "哈哈少儿"],
        urls: ["http://63.141.230.178:82/gslb/zbdq5.m3u8?id=xdkthd"],
      },
      {
        name: "卡酷少儿",
        aliases: ["卡酷卡通", "卡酷动画"],
        urls: [
          "http://183.237.71.182:40000/hls/51/index.m3u8",
          "http://218.13.170.98:9901/tsfile/live/1021_1.m3u8",
          "http://43.132.81.161/brtv-play.v.btime.com/live/btv_sn_20170706_s10.m3u8",
        ],
      },
      {
        name: "优漫卡通",
        urls: [
          "http://183.237.71.182:40000/hls/58/index.m3u8",
          "http://120.198.84.146:9901/tsfile/live/1067_1.m3u8",
          "http://204.12.221.218:8181/3m1080p/ymkt.m3u8",
        ],
      },
      {
        name: "嘉佳卡通",
        urls: ["http://183.237.71.182:40000/hls/72/index.m3u8"],
      },
      {
        name: "浙江少儿",
        urls: ["https://ali-m-l.cztv.com/channels/lantian/channel008/1080p.m3u8"],
      },
      {
        name: "广东少儿",
        urls: ["http://183.237.71.182:40000/hls/71/index.m3u8"],
      },
    ],
  },
  {
    title: "卫视",
    channels: [
      {"name": "北京卫视", "urls": ["http://204.12.221.218:8181/3m1080p/bjws.m3u8"]},
      {"name": "东方卫视", "urls": ["https://bp-resource-dfl.bestv.cn/148/3/video.m3u8", "http://bp-resource-dfl.bestv.cn/155/3/video.m3u8"]},
      {"name": "湖南卫视", "urls": ["http://hlsal-ldvt.qing.mgtv.com/nn_live/nn_x64/Y2RuZXhfaWQ9YWxfaGxzX2xkdnQmZT02OTE0NjA0JnY9MSZpZD1ITldTWkdTVCZzPTcwN2RiYTc2YzJjNmJmMTQ4MmUyZGYzOWU2NWM3YWFi/HNWSZGST.m3u8"]},
      {"name": "浙江卫视", "urls": ["http://ali-xwl.cztv.com/live/channel011080Plxw.m3u8", "http://ali-m-l.cztv.com/channels/lantian/channel01/1080p.m3u8"]},
      {"name": "江苏卫视", "urls": ["http://221.7.175.154:8445/tsfile/live/0127_1.m3u8?key=txiptv&playlive=1&authid=0", "http://218.104.239.114:9901/tsfile/live/0127_1.m3u8?key=txiptv&playlive=1&authid=0"]},
      {"name": "广东卫视", "urls": ["http://58.56.162.102:4466/newlive/live/hls/25/live.m3u8", "http://120.238.94.82:9901/tsfile/live/1009_1.m3u8"]},
      {"name": "东南卫视", "urls": ["http://60.13.52.236:65500/newlive/live/hls/35/live.m3u8"]},
      {"name": "山东卫视", "urls": ["http://173.208.212.130:8181/720p/sdws.m3u8"]},
      {"name": "安徽卫视", "urls": ["http://60.223.94.153:9003/hls/23/index.m3u8", "http://120.40.39.246:352/newlive/live/hls/31/live.m3u8"]},
      {"name": "天津卫视", "urls": ["http://110.72.84.47:808/hls/1009/index.m3u8", "http://110.72.84.64:808/hls/1009/index.m3u8"]},
      {"name": "河北卫视", "urls": ["http://222.89.19.132:808/hls/42/index.m3u8"]},
      {"name": "江西卫视", "urls": ["http://110.72.84.44:808/hls/41/index.m3u8", "http://110.72.84.47:808/hls/41/index.m3u8"]},
      {"name": "重庆卫视", "urls": ["http://110.72.84.47:808/hls/33/index.m3u8", "http://110.72.84.64:808/hls/33/index.m3u8", "http://110.72.84.44:808/hls/33/index.m3u8"]},
      {"name": "广西卫视", "urls": ["http://110.72.84.64:808/hls/9/index.m3u8"]},
      {"name": "山西卫视", "urls": ["http://110.72.84.44:808/hls/42/index.m3u8", "http://222.89.19.132:808/hls/56/index.m3u8"]},
      {"name": "黑龙江卫视", "urls": ["http://60.223.94.153:9003/hls/31/index.m3u8"]},
      {"name": "海南卫视", "urls": ["http://222.89.19.132:808/hls/57/index.m3u8"]},
      {"name": "内蒙古卫视", "urls": ["http://play1-qk.nmtv.cn/live/1769652018126032.m3u8"]},
      {"name": "陕西卫视", "urls": ["http://60.223.94.153:9003/hls/21/index.m3u8", "http://107.150.60.122/live/snwshd.m3u8"]},
      {"name": "甘肃卫视", "urls": ["https://live.gstv.com.cn/live/oxfhvoy.m3u8", "http://58.56.162.102:4466/newlive/live/hls/46/live.m3u8"]},
      {"name": "青海卫视", "urls": ["http://58.56.162.102:4466/newlive/live/hls/42/live.m3u8"]},
      {"name": "西藏卫视", "urls": ["http://58.56.162.102:4466/newlive/live/hls/45/live.m3u8"]},
      {"name": "新疆卫视", "urls": ["http://60.220.167.63:9003/hls/23/index.m3u8", "http://192.151.150.154/live/xjws.m3u8"]},
      {"name": "贵州卫视", "urls": ["http://219.147.245.238:25480/newlive/live/hls/40/live.m3u8"]},
    ],
  },
  {
    title: "国际频道",
    channels: [
      {"name": "CGTN 阿语", "urls": ["https://0472.org/hls/cgtna.m3u8"]},
      {"name": "CGTN 西语", "urls": ["http://espanol-liveali.cgtn.com/hls/LSveOGBaBw41Ea7ukkVAUdKQ220802LSTexu6xAuFH8VZNBLE1ZNEa220802cd.m3u8", "https://0472.org/hls/cgtnx.m3u8"]},
    ],
  },
];
