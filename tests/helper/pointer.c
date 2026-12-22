// simulated client with two windows: does the pointer cross, and does it show on the right one?
#include <SDL3/SDL.h>
#include <stdio.h>
static SDL_Window *w[2]; static SDL_Renderer *r[2]; static SDL_Texture *t[2]; static SDL_WindowID last; static float lx,ly; static int bw;
static void loop(int ms){ Uint64 end=SDL_GetTicks()+ms; SDL_Event e; while(SDL_GetTicks()<end){ SDL_WaitEventTimeout(NULL,5); while(SDL_PeepEvents(&e,1,SDL_GETEVENT,SDL_EVENT_FIRST,SDL_EVENT_LAST)>0){ if(e.type==SDL_EVENT_MOUSE_MOTION){last=e.motion.windowID;lx=e.motion.x;ly=e.motion.y;} if(e.type==SDL_EVENT_MOUSE_BUTTON_DOWN) bw=e.button.windowID==SDL_GetWindowID(w[1]); } } }
static void mv(float x,float y){ SDL_Event e={0}; e.motion.type=SDL_EVENT_MOUSE_MOTION; e.motion.windowID=SDL_GetWindowID(w[0]); e.motion.xrel=x; e.motion.yrel=y; SDL_PushEvent(&e); loop(120); }
static int lit(int i){ SDL_SetRenderTarget(r[i],NULL); return 0; }
int main(void){ SDL_Init(SDL_INIT_VIDEO); int bad=0;
 for(int i=0;i<2;i++){ w[i]=SDL_CreateWindow("t",320,200,SDL_WINDOW_BORDERLESS); SDL_SetWindowPosition(w[i],i*320,0); SDL_SyncWindow(w[i]); r[i]=SDL_CreateRenderer(w[i],NULL); t[i]=SDL_CreateTexture(r[i],SDL_PIXELFORMAT_ARGB8888,SDL_TEXTUREACCESS_TARGET,320,200);
  SDL_SetRenderTarget(r[i],t[i]); SDL_SetRenderDrawColor(r[i],40,40,40,255); SDL_RenderClear(r[i]); SDL_SetRenderTarget(r[i],NULL); SDL_RenderTexture(r[i],t[i],NULL,NULL); SDL_RenderPresent(r[i]); }
 loop(500); int x,y; SDL_GetWindowPosition(w[1],&x,&y); printf("second window at %d,%d\n",x,y); (void)lit;
#define T(name,c) do{ int ok=(c); printf("%s %s (window %d, %.0f,%.0f)\n",ok?"pass":"FAIL",name,last==SDL_GetWindowID(w[1]),lx,ly); bad+=!ok; }while(0)
 mv(-1000,-1000); T("top left corner",last==SDL_GetWindowID(w[0])&&lx==0&&ly==0);
 mv(300,50); T("moves",lx==300&&ly==50);
 mv(40,0); T("crosses to window 2",last==SDL_GetWindowID(w[1])&&lx==20&&ly==50);
 SDL_Event b={0}; b.button.type=SDL_EVENT_MOUSE_BUTTON_DOWN; b.button.windowID=SDL_GetWindowID(w[0]); SDL_PushEvent(&b); loop(50); T("click goes to window 2",bw);
 mv(5000,5000); T("stops at the far edge",lx==319&&ly==199);
 mv(-330,0); T("back to window 1",last==SDL_GetWindowID(w[0])&&lx==309);
 SDL_HideCursor(); mv(5000,0); T("hidden pointer stays (games)",last==SDL_GetWindowID(w[0])&&lx==309);
 SDL_ShowCursor(); mv(20,0); T("after the game",last==SDL_GetWindowID(w[1])&&lx==9);
 printf("%d failed\n",bad); return bad; }
