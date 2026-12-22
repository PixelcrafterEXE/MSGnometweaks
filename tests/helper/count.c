#define _GNU_SOURCE
#include <SDL3/SDL.h>
#include <dlfcn.h>
#include <stdio.h>
int shown_n, shown_last=-1;
bool SDL_RenderPresent(SDL_Renderer *r){ static bool(*f)(SDL_Renderer*); if(!f) f=dlsym(RTLD_NEXT,"SDL_RenderPresent");
 SDL_Rect a={5,5,1,1}; SDL_Surface *s=SDL_RenderReadPixels(r,&a); Uint8 c=0,x; if(s){SDL_ReadSurfacePixel(s,0,0,&c,&x,&x,&x);SDL_DestroySurface(s);} shown_n++; shown_last=c; return f(r);} 
