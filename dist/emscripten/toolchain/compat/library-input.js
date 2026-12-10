/* Corrections for Emscripten 3.1.24's GLUT input, queries, idle loop, and mirrored GLFW modifiers. */
mergeInto(LibraryManager.library,{
  $GLLabInput__deps:['$GLUT','$GLFW','$Browser'],
  $GLLabInput__postset:'GLLabInput.install();',
  $GLLabInput:{
    entry:0,
    mouseWheel:0,
    idleTimer:0,
    idleGen:0,
    cursor:0x0064,
    actionOnWindowClose:0,
    ctxMajor:2,
    ctxMinor:1,
    ctxFlags:0,
    ctxProfile:2,
    prepare:function(event){
      if(event.type==='keydown'||event.type==='keyup'){Browser.mouseX=event.x;Browser.mouseY=event.y;}
      // GLFW reads modifier keys from its polling state, not event modifier flags.
      if(GLFW.active){for(var i=0;i<4;i++){if((event.type==='keydown'||event.type==='keyup')&&event.key===['Shift','Control','Alt','Meta'][i])continue;GLFW.active.keys[340+i]=(event.modifiers&(1<<i))?1:0;GLFW.active.keys[344+i]=0;}}
      if(event.type==='entry'&&GLLabInput.entry){GLUT.modifiers=event.modifiers&7;var callback=GLLabInput.entry;{{{ makeDynCall('vi','callback') }}}(event.state);}
    },
    install:function(){
      var special=GLUT.getSpecialKey;
      GLUT.getSpecialKey=function(code){return code===8||code===46?null:special(code);};
      var ascii=GLUT.getASCIIKey;
      GLUT.getASCIIKey=function(event){
        var controls={Backspace:8,Delete:127,Enter:13,Escape:27,Tab:9};
        if(controls[event.key]!==undefined)return controls[event.key];
        if(event.key&&event.key.length===1){var value=event.key.charCodeAt(0);if(event.ctrlKey&&value>=64&&value<=127)return value&31;return value<=255?value:null;}
        return ascii(event);
      };
      // Upstream computes the new position, then mistakenly passes the old one.
      GLUT.onMousemove=function(event){
        var x=Browser.mouseX,y=Browser.mouseY;Browser.calculateMouseEvent(event);
        if(x===Browser.mouseX&&y===Browser.mouseY)return;
        var callback=GLUT.buttons?GLUT.motionFunc:event.target===Module.canvas?GLUT.passiveMotionFunc:0;
        if(callback){event.preventDefault();GLUT.saveModifiers(event);{{{ makeDynCall('vii','callback') }}}(Browser.mouseX,Browser.mouseY);}
      };
      var prevWheel=GLUT.onMouseWheel;
      GLUT.onMouseWheel=function(event){
        if(GLLabInput.mouseWheel)return;
        if(prevWheel)prevWheel(event);
      };
      // 3.1.24 registers mousewheel only. Modern wheels need glutMouseWheelFunc or button 3/4 DOWN+UP pulses.
      Module.canvas.addEventListener('wheel',function(event){
        if(!event.deltaY)return;
        if(!GLLabInput.mouseWheel&&!GLUT.mouseFunc)return;
        Browser.calculateMouseEvent(event);GLUT.saveModifiers(event);event.preventDefault();
        if(GLLabInput.mouseWheel){
          var wheelCb=GLLabInput.mouseWheel,dir=event.deltaY<0?1:-1;
          {{{ makeDynCall('viiii','wheelCb') }}}(0,dir,Browser.mouseX,Browser.mouseY);
        }else{
          var callback=GLUT.mouseFunc,button=event.deltaY<0?3:4;
          {{{ makeDynCall('viiii','callback') }}}(button,0,Browser.mouseX,Browser.mouseY);
          {{{ makeDynCall('viiii','callback') }}}(button,1,Browser.mouseX,Browser.mouseY);
        }
      },{passive:false});
    }
  },
  glutEntryFunc__deps:['$GLLabInput'],
  glutEntryFunc:function(callback){GLLabInput.entry=callback;},
  glutMouseWheelFunc__deps:['$GLLabInput'],
  glutMouseWheelFunc:function(callback){GLLabInput.mouseWheel=callback;},
  glutIdleFunc__proxy:'sync',
  glutIdleFunc__deps:['$GLUT','$GLLabInput','$safeSetTimeout'],
  glutIdleFunc__sig:'vi',
  glutIdleFunc:function(func){
    if(GLLabInput.idleTimer){clearTimeout(GLLabInput.idleTimer);GLLabInput.idleTimer=0;}
    var gen=++GLLabInput.idleGen;
    GLUT.idleFunc=func;
    if(!func)return;
    function callback(){
      GLLabInput.idleTimer=0;
      if(gen!==GLLabInput.idleGen||!GLUT.idleFunc)return;
      {{{ makeDynCall('v','GLUT.idleFunc') }}}();
      if(gen===GLLabInput.idleGen&&GLUT.idleFunc){
        GLLabInput.idleTimer=safeSetTimeout(callback,4);
      }
    }
    GLLabInput.idleTimer=safeSetTimeout(callback,0);
  },
  glutPostRedisplay__proxy:'sync',
  glutPostRedisplay__deps:['$GLUT','$Browser'],
  glutPostRedisplay__sig:'v',
  glutPostRedisplay:function(){
    if(GLUT.displayFunc&&!GLUT.requestedAnimationFrame){
      GLUT.requestedAnimationFrame=true;
      Browser.requestAnimationFrame(function(){
        GLUT.requestedAnimationFrame=false;
        Browser.mainLoop.runIter(function(){
          if(GLUT.displayFunc){
            {{{ makeDynCall('v','GLUT.displayFunc') }}}();
            if((GLUT.initDisplayMode&0x0002)===0){
              if(typeof _gllab_auto_flush==='function')_gllab_auto_flush();
              else if(typeof _glFlush==='function')_glFlush();
            }
          }
        });
      });
    }
  },
  glutGet__proxy:'sync',
  glutGet__deps:['$GLUT','$GLLabInput'],
  glutGet__sig:'ii',
  glutGet:function(type){
    var attrs=(Module.ctx&&Module.ctx.getContextAttributes)?Module.ctx.getContextAttributes():null;
    var canvas=Module['canvas']||{width:0,height:0};
    switch(type){
      case 0x0064: /* GLUT_WINDOW_X */ return 0;
      case 0x0065: /* GLUT_WINDOW_Y */ return 0;
      case 0x0066: /* GLUT_WINDOW_WIDTH */ return canvas.width;
      case 0x0067: /* GLUT_WINDOW_HEIGHT */ return canvas.height;
      case 0x0068: /* GLUT_WINDOW_BUFFER_SIZE */ return (attrs&&attrs.alpha)?32:24;
      case 0x0069: /* GLUT_WINDOW_STENCIL_SIZE */ return (attrs&&attrs.stencil)?8:0;
      case 0x006A: /* GLUT_WINDOW_DEPTH_SIZE */ return (attrs&&attrs.depth)?24:0;
      case 0x006B: /* GLUT_WINDOW_RED_SIZE */ return 8;
      case 0x006C: /* GLUT_WINDOW_GREEN_SIZE */ return 8;
      case 0x006D: /* GLUT_WINDOW_BLUE_SIZE */ return 8;
      case 0x006E: /* GLUT_WINDOW_ALPHA_SIZE */ return (attrs&&attrs.alpha)?8:0;
      case 0x006F: /* GLUT_WINDOW_ACCUM_RED_SIZE */
      case 0x0070: /* GLUT_WINDOW_ACCUM_GREEN_SIZE */
      case 0x0071: /* GLUT_WINDOW_ACCUM_BLUE_SIZE */
      case 0x0072: /* GLUT_WINDOW_ACCUM_ALPHA_SIZE */ return 0;
      case 0x0073: /* GLUT_WINDOW_DOUBLEBUFFER */ return (GLUT.initDisplayMode&0x0002)?1:0;
      case 0x0074: /* GLUT_WINDOW_RGBA */ return (GLUT.initDisplayMode&0x0001)?0:1;
      case 0x0075: /* GLUT_WINDOW_PARENT */ return 0;
      case 0x0076: /* GLUT_WINDOW_NUM_CHILDREN */ return 0;
      case 0x0077: /* GLUT_WINDOW_COLORMAP_SIZE */ return 0;
      case 0x0078: /* GLUT_WINDOW_NUM_SAMPLES */ return (attrs&&attrs.antialias)?4:0;
      case 0x0079: /* GLUT_WINDOW_STEREO */ return 0;
      case 0x007A: /* GLUT_WINDOW_CURSOR */ return GLLabInput.cursor;
      case 0x007B: /* GLUT_WINDOW_FORMAT_ID */ return 1;
      case 0x007C: /* GLUT_INIT_STATE */ return GLUT.initTime?1:0;
      case 0x00C8: /* GLUT_SCREEN_WIDTH */ return canvas.width;
      case 0x00C9: /* GLUT_SCREEN_HEIGHT */ return canvas.height;
      case 0x00CA: /* GLUT_SCREEN_WIDTH_MM */ return Math.round(canvas.width*25.4/96);
      case 0x00CB: /* GLUT_SCREEN_HEIGHT_MM */ return Math.round(canvas.height*25.4/96);
      case 0x012C: /* GLUT_MENU_NUM_ITEMS */
        return (typeof GLLabMenus!=='undefined'&&GLLabMenus.menus&&GLLabMenus.menus[GLLabMenus.current])?GLLabMenus.menus[GLLabMenus.current].items.length:0;
      case 0x0190: /* GLUT_DISPLAY_MODE_POSSIBLE */ return 1;
      case 0x01F4: /* GLUT_INIT_WINDOW_X */ return 0;
      case 0x01F5: /* GLUT_INIT_WINDOW_Y */ return 0;
      case 0x01F6: /* GLUT_INIT_WINDOW_WIDTH */ return GLUT.initWindowWidth;
      case 0x01F7: /* GLUT_INIT_WINDOW_HEIGHT */ return GLUT.initWindowHeight;
      case 0x01F8: /* GLUT_INIT_DISPLAY_MODE */ return GLUT.initDisplayMode;
      case 0x01F9: /* GLUT_ACTION_ON_WINDOW_CLOSE */ return GLLabInput.actionOnWindowClose;
      case 0x0200: /* GLUT_INIT_MAJOR_VERSION */ return GLLabInput.ctxMajor;
      case 0x0201: /* GLUT_INIT_MINOR_VERSION */ return GLLabInput.ctxMinor;
      case 0x0202: /* GLUT_INIT_FLAGS */ return GLLabInput.ctxFlags;
      case 0x0203: /* GLUT_INIT_PROFILE */ return GLLabInput.ctxProfile;
      case 0x02BC: /* GLUT_ELAPSED_TIME */ return Date.now()-(GLUT.initTime||Date.now());
      default: return 0;
    }
  },
  glutSetCursor__proxy:'sync',
  glutSetCursor__deps:['$GLLabInput'],
  glutSetCursor__sig:'vi',
  glutSetCursor:function(cursor){
    GLLabInput.cursor=cursor;
    var cursorStyle='auto';
    switch(cursor){
      case 0x0002: cursorStyle='pointer'; break;
      case 0x0004: cursorStyle='help'; break;
      case 0x0007: cursorStyle='wait'; break;
      case 0x0008: cursorStyle='text'; break;
      case 0x0009:
      case 0x0066: /* GLUT_CURSOR_FULL_CROSSHAIR */ cursorStyle='crosshair'; break;
      case 0x000A: cursorStyle='ns-resize'; break;
      case 0x000B: cursorStyle='ew-resize'; break;
      case 0x000C: cursorStyle='n-resize'; break;
      case 0x000D: cursorStyle='s-resize'; break;
      case 0x000E: cursorStyle='w-resize'; break;
      case 0x000F: cursorStyle='e-resize'; break;
      case 0x0010: cursorStyle='nw-resize'; break;
      case 0x0011: cursorStyle='ne-resize'; break;
      case 0x0012: cursorStyle='se-resize'; break;
      case 0x0013: cursorStyle='sw-resize'; break;
      case 0x0065: cursorStyle='none'; break;
      default: cursorStyle='auto'; break;
    }
    if(Module['canvas'])Module['canvas'].style.cursor=cursorStyle;
  }
});
