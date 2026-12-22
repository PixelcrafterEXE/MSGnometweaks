#include <SDL3/SDL.h>
#include <stdio.h>
extern int shown_n, shown_last;
static void loop(int ms){ Uint64 end=SDL_GetTicks()+ms; SDL_Event e; while(SDL_GetTicks()<end){ SDL_WaitEventTimeout(NULL,10); while(SDL_PeepEvents(&e,1,SDL_GETEVENT,SDL_EVENT_FIRST,SDL_EVENT_LAST)>0); } }
static SDL_Window *w; static SDL_Renderer *r; static SDL_Texture *t;
static void draw(int c){ SDL_SetRenderTarget(r,t); SDL_SetRenderDrawColor(r,c,0,0,255); SDL_RenderClear(r); SDL_SetRenderTarget(r,NULL); SDL_RenderTexture(r,t,NULL,NULL); SDL_RenderPresent(r); }
static void open_w(void){ w=SDL_CreateWindow("t",320,200,0); r=SDL_CreateRenderer(w,NULL); t=SDL_CreateTexture(r,SDL_PIXELFORMAT_ARGB8888,SDL_TEXTUREACCESS_TARGET,320,200); }
int main(void){ int bad=0; SDL_Init(SDL_INIT_VIDEO);
 for(int round=0;round<3;round++){ open_w(); loop(60);
  for(int k=0;k<20;k++){ int gap=(k*3)%17, n0=shown_n; draw(0); SDL_Delay(gap); draw(100+k+round*30); loop(150); int n1=shown_n; loop(100);
   if(shown_last!=100+k+round*30){ bad++; } if(shown_n!=n1) printf("does not come to rest\n"); (void)n0; }
  if(round%2) SDL_DestroyTexture(t); SDL_DestroyRenderer(r); SDL_DestroyWindow(w); loop(60); }
 printf("last picture missing: %d of 60, pictures shown %d\n",bad,shown_n); return bad!=0; }
