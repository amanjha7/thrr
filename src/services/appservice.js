const FormData = require('form-data');
const qs = require('qs');
const axios = require('axios');
const jwt = require('jsonwebtoken');
const { ConnectionFilter } = require('../filters/connectionfilter');
const { WebhookDetailsFilter } = require('../filters/webhookdetailsfilter');
const { APP_URLS, REDIRECT_URI, TRIGGER_NAME, variables } = require('../constants/appconstants')
const { getSavedConnection, deleteConnection, updateConnection } = require('../dbhelper/connectiondao')
const { updateWebhookDetails, getSavedWebhookDetails, deleteWebhookDetails } = require('../dbhelper/webhookdetailsdao');
const { fetchAccessToken, generateCryptoSignature } = require('../utils/apputils');
const {logger} = require('../config/logger');
const fs = require('fs');
const { threadsClient } = require('../utils/threadsclient');

const THREAD_POST_CREATED_SAMPLE = `{
	"event": "post_created",
	"platform": "threads",
	"posts": [
		{
			"type": "image_post",
			"data": {
				"id": "123456789012345"
			}
		}
	],
	"caption": "Hello Threads!",
	"images": [
		{
			"file_url": "https://example.com/image.jpg"
		}
	],
	"videos": [],
	"timestamp": 1718000000000
}`;

const processSubscription = async (data, type) => {
  logger.info('Entering processSubscription(). Data : ', data, ' and Type : ', type);
  //Get the connection id from request
  let appInstanceId = data.context.app_instance_id;
  //Fetch the data related to this connectionId in the database
  let filter = new ConnectionFilter();
  filter.appInstanceIdArray = appInstanceId;
    let result = await getSavedConnection(filter);
    if (result?.length) {
      for (let conn of result) {
        let inputObj = {};
        inputObj.automation_id = data.automation_id;
        inputObj.connection_id = conn._id;
        inputObj.pronnel_webhook_url = data.pronnel_webhook_url;
        inputObj.trigger_type = type;
        if (data?.context?.field_details) {
          inputObj.field_details = data?.context?.field_details;
        }

        let webhookDetailsFilter = new WebhookDetailsFilter();
        webhookDetailsFilter.automationIdArray = data.automation_id;
        webhookDetailsFilter.connectionIdArray = conn._id;
        webhookDetailsFilter.pronnelWebhookUrlArray = data.pronnel_webhook_url;

        await updateWebhookDetails(webhookDetailsFilter, inputObj);
      }
    }
    logger.info('Leaving processSubscription()');

};

const processUnsubscription = async (data, type) => {
  logger.info('Entering processUnsubscription(). Data : ', data, ' and Type : ', type);
  //Get the connection id from request
  let appInstanceId = data.context.app_instance_id;
  //Fetch the data related to this connectionId in the database
  let filter = new ConnectionFilter();
  filter.appInstanceIdArray = appInstanceId;

    let result = await getSavedConnection(filter);
    if (result?.length) {
      for (let conn of result) {
        let filter = new WebhookDetailsFilter();
        filter.automationIdArray = data?.automation_id;
        filter.connectionIdArray = conn?._id;
        filter.pronnelWebhookUrlArray = data?.pronnel_webhook_url;
        filter.triggerTypeArray = type;
        await deleteWebhookDetails(filter);
      }
    }
  logger.info('Leaving processUnsubscription()');
};

const processWebhookSample = async (type) => {
  logger.info('Entering processWebhookSample(). Type Received : ', type);
  let dataObj = {}
  switch (type) {
    case TRIGGER_NAME.BRANCH_CREATED: dataObj = JSON.parse(BRANCH_CREATED_SAMPLE);
      break;
    case TRIGGER_NAME.BRANCH_DELETED: dataObj = JSON.parse(BRANCH_DELETED_SAMPLE);
      break;
    case TRIGGER_NAME.COMMIT_CREATED: dataObj = JSON.parse(COMMIT_CREATED_SAMPLE);
      break;
    case TRIGGER_NAME.PULL_REQ_CREATED: dataObj = JSON.parse(PULL_REQ_CREATED_SAMPLE);
      break;
    case TRIGGER_NAME.PULL_REQ_MERGED: dataObj = JSON.parse(PULL_REQ_MERGED_SAMPLE);
      break;
    case TRIGGER_NAME.PULL_REQ_COMMENTED: dataObj = JSON.parse(PULL_REQ_COMMENTED_SAMPLE);
      break;
    case TRIGGER_NAME.THREADS_POST_CREATED:
    case TRIGGER_NAME.THREAD_POST_CREATED:
      dataObj = JSON.parse(THREAD_POST_CREATED_SAMPLE);
      break;
  }
  logger.info('Leaving processWebhookSample()');
  return dataObj;
};

async function invokeWebhook(catchookUrl, data) {
  logger.info('Entering invokeWebhook(). Catchhook url = ', catchookUrl, ' and data = ', data);
  let hexSignature = generateCryptoSignature(data, process.env.APP_SIGNING_SECRET);
  let config = {
    method: 'POST',
    url: process.env.PRONNEL_HOST_URL + catchookUrl,
    headers: {
      'Accept': 'application/json',
      "x-signature-sha256": `sha256=${hexSignature}`
    },
    data: data
  }
  try {
    const response = await axios.request(config);
    if (response?.status == 200) {
      logger.info('Leaving invokeWebhook() with HTTP status 200. Webhook successfully invoked');
    }
    else {
      logger.info('Leaving invokeWebhook() with HTTP status != 200 . Webhook could not be successfully invoked');
    }
  }
  catch (err) {
    logger.error('Error encountered in invokeWebhook(). Error is : ', err);
    logger.info('Leaving invokeWebhook() from catch block.')
    throw err;
  }
}

const processWebhook = async (payload, event) => {
  logger.info('Entering processWebhook(). Payload : ', payload, ' and event : ', event);
  try {
    let triggerType = determineTriggerType(event, payload);
    let filter = new WebhookDetailsFilter();
    filter.triggerTypeArray = triggerType;
    let result = await getSavedWebhookDetails(filter);
    switch (triggerType) {
      case TRIGGER_NAME.BRANCH_CREATED:
      case TRIGGER_NAME.BRANCH_DELETED:
        await handleBranchWebhook(payload, result);
        break;
      case TRIGGER_NAME.THREADS_POST_CREATED:
      case TRIGGER_NAME.THREAD_POST_CREATED:
        await handleThreadsWebhook(payload, result);
        break;
      default:
        logger.info('Inside process webhook switch. Encountered unhandled triggerType case!');
    }
    logger.info('Leaving processWebhook()');
  }
  catch (err) {
    logger.error('Error encountered in processWebhook(). Error is : ', err);
    throw err;
  }
};

async function handleBranchWebhook(payload, dbResult) {
  let sourceRepoId = payload?.repository?.id;
  if (dbResult?.length) {
    for (let res of dbResult) {
      let catchHookUrl = res.pronnel_webhook_url;
      let field_details = res?.field_details;
      let fixed_fields = field_details?.fixed_fields;
      if (fixed_fields) {
        let repoId = fixed_fields?.repository?.field_value?.value;
        if (sourceRepoId === repoId) {
          await invokeWebhook(catchHookUrl, payload);
        }
      }
    }
  }
}

async function handleThreadsWebhook(payload, dbResult) {
  if (dbResult?.length) {
    for (let res of dbResult) {
      let catchHookUrl = res.pronnel_webhook_url;
      await invokeWebhook(catchHookUrl, payload);
    }
  }
}

function determineTriggerType(event, payload) {
  if (payload && payload.object === 'threads') {
    return TRIGGER_NAME.THREADS_POST_CREATED;
  }
  let triggerType;
  switch (event) {
    case 'create':
      if (payload.ref_type === 'branch') {
        triggerType = TRIGGER_NAME.BRANCH_CREATED
      }
      break;
    case 'delete':
      if (payload.ref_type === 'branch') {
        triggerType = TRIGGER_NAME.BRANCH_DELETED
      }
      break;
    case 'pull_request':
      if (payload.action === 'opened') {
        triggerType = TRIGGER_NAME.PULL_REQ_CREATED
      }
      else if (payload.action === 'closed' && payload?.pull_request?.merged) {
        triggerType = TRIGGER_NAME.PULL_REQ_MERGED
      }
      break;
    case 'pull_request_review_comment':
      if (payload.action === 'created') {
        triggerType = TRIGGER_NAME.PULL_REQ_COMMENTED
      }
    case 'push':
      if (payload.commits && payload.commits?.length > 0) {
        triggerType = TRIGGER_NAME.COMMIT_CREATED;
      }
    default:
      logger.info(`Unhandled event: ${event}`);
  }
  return triggerType;
}

const handleExchangeCode = async (data, context) => {
  const { fb_user_token } = data;

  try {
    const response = await axios.get(`${process.env.FB_BASE_URL}/oauth/access_token`, {
      params: {
        grant_type:'fb_exchange_token',
        client_id: process.env.APP_CLIENT_ID,
        client_secret: process.env.APP_CLIENT_SECRET,
        fb_exchange_token:fb_user_token
      }
    });
    const { data: { data: pages } } = await axios.get(`${process.env.FB_BASE_URL}/me/accounts?access_token=${response.data.access_token}`);
    let connectionObj = { access_token: response.data.access_token, pronnel_user_id: context?.user_id, app_instance_id: context?.app_instance_id, org_id: context.org_id, workfolder_id: context.workfolder_id, access_token_expiry_time: Date.now() + (50 * 24 *  60 * 60 * 1000) };
    let connectionfilter = new ConnectionFilter();
    connectionfilter.appInstanceIdArray = context.app_instance_id;
    await updateConnection(connectionfilter, connectionObj);
    return {"status":"success"};
  } catch (err) {
    logger.error(err.response?.data || err.message);
    throw err
  }
}


async function fetchPages(data, context) {
  logger.info("Entering fetchPages with data ", data, " Context : ", context);
  try {
    if (context.app_instance_id == "{{variable.curr_instance}}") {
      return { options: [{ label: 'User selected Page', value: variables.USER_SELECTED_PAGEID }] };
    }

    const access_token = await fetchAccessToken({ context });

    // Fetch all pages with insta business account IDs
    const { data: { data: pages } } = await axios.get(
      `${process.env.FB_BASE_URL}/me/accounts?fields=id,name,access_token,category,instagram_business_account&access_token=${access_token}`
    );

    // For each page, if insta_id exists -> fetch IG details
    const enrichedPages = await Promise.all(
      pages.map(async (p) => {
        let insta_details = null;
        if (p.instagram_business_account?.id) {
          try {
            const { data: ig } = await axios.get(
              `${process.env.FB_BASE_URL}/${p.instagram_business_account.id}?fields=id,username,profile_picture_url,name&access_token=${p.access_token}`
            );
            insta_details = ig;
          } catch (err) {
            logger.warn(`Could not fetch Instagram details for page ${p.id}`, err.message);
          }
        }

        return {
          label: p.name,
          value: p.id,
          access_token: p.access_token,
          category: p.category,
          id: p.id,
          name: p.name,
          instagram: insta_details // nested insta details here
        };
      })
    );

    return { options: enrichedPages };

  } catch (err) {
    logger.error("Error occurred at fetchPages(). Error is ", err);
    throw err;
  }
}


async function handleUserSelectedPage(context) {
  logger.info("Entering handleUserSelectedPage() with Context :", context);
  try{
    let connectionFilter = new ConnectionFilter();
    connectionFilter.appInstanceIdArray = context.app_instance_id;
    let connection = await getSavedConnection(connectionFilter);
    return connection[0]?.share_page_id
  } catch(err){
    logger.error("Error Occured at handleUserSelectedPage(). Error is ", err);
    throw err;
  }
}

async function processCreatePost(body, context) {
  logger.info(`Entering processCreatePost() with body: ${JSON?.stringify(body)} and context: ${JSON?.stringify(context)}`);
  try {
    const userAccessToken = await fetchAccessToken({ context });
    const fixed_fields = body?.field_details?.fixed_fields || {};
    const caption = fixed_fields?.caption?.field_value || '';
    const rawImage = fixed_fields?.image?.field_value;
    const images = rawImage ? (Array.isArray(rawImage) ? rawImage : [rawImage]) : [];
    const rawVideo = fixed_fields?.video?.field_value;
    const videos = rawVideo ? (Array.isArray(rawVideo) ? rawVideo : [rawVideo]) : [];

    // Check if the connection type is threads, or the platform field specifies threads
    let isThreads = false;
    let connectionResult = [];
    if (context && context.app_instance_id) {
      let filter = new ConnectionFilter();
      filter.appInstanceIdArray = [context.app_instance_id];
      connectionResult = await getSavedConnection(filter);
      if (connectionResult && connectionResult.length > 0 && connectionResult[0].type === 'threads') {
        isThreads = true;
      }
    }
    if (fixed_fields?.platform?.field_value === 'threads') {
      isThreads = true;
    }

    if (isThreads) {
      const posts = [];
      async function waitForThreadsMediaReady(mediaId) {
        const MAX_RETRIES = 40;
        const DELAY = 8000; // 8 seconds
        for (let i = 0; i < MAX_RETRIES; i++) {
          const { data } = await threadsClient.get(`/${mediaId}`, {
            params: {
              fields: 'status_code',
              access_token: userAccessToken
            },
            context: context
          });
          if (data.status_code === 'FINISHED') return;
          if (data.status_code === 'ERROR') throw new Error('Threads media processing failed.');
          await new Promise(r => setTimeout(r, DELAY));
        }
        throw new Error('Media processing timed out.');
      }

      if (images.length === 0 && videos.length === 0) {
        logger.info('Creating text-only Threads post.');
        const { data } = await threadsClient.post(`/me/threads`, null, {
          params: {
            media_type: 'TEXT',
            text: caption,
            access_token: userAccessToken
          },
          context: context
        });
        const containerId = data.id;
        const publishResp = await threadsClient.post(`/me/threads_publish`, null, {
          params: {
            creation_id: containerId,
            access_token: userAccessToken
          },
          context: context
        });
        posts.push({ type: 'text_post', data: publishResp.data });
      } else {
        await handlePostToThreads(images, caption, userAccessToken, waitForThreadsMediaReady, posts, videos, context);
      }

      logger.info(`Threads Post created successfully : ${JSON?.stringify(posts)}`);

      // Invoke automation triggers if any are subscribed
      if (connectionResult && connectionResult.length > 0) {
        try {
          let webhookFilter = new WebhookDetailsFilter();
          webhookFilter.connectionIdArray = [connectionResult[0]._id];
          webhookFilter.triggerTypeArray = [TRIGGER_NAME.THREADS_POST_CREATED, TRIGGER_NAME.THREAD_POST_CREATED];
          let webhooks = await getSavedWebhookDetails(webhookFilter);
          if (webhooks && webhooks.length > 0) {
            for (let hook of webhooks) {
              let payload = {
                event: 'post_created',
                platform: 'threads',
                posts: posts,
                caption: caption,
                images: images,
                videos: videos,
                timestamp: Date.now()
              };
              await invokeWebhook(hook.pronnel_webhook_url, payload);
            }
          }
        } catch (triggerErr) {
          logger.error('Error invoking trigger webhooks for Threads post:', triggerErr);
        }
      }

      return posts;
    }

    const { data: { data: pages } } = await axios.get(`${process.env.FB_BASE_URL}/me/accounts?fields=id,name,access_token,category,instagram_business_account&access_token=${userAccessToken}`);
    let pageId = fixed_fields?.page?.field_value?.value ?? '';
    if (pageId == variables.USER_SELECTED_PAGEID) { pageId = await handleUserSelectedPage(context); }
    const page = pages.find(p => p.id == pageId);
    if (!pageId || !page) throw new Error('Page ID is required.');
    if (images.length === 0 && videos.length === 0) { throw new Error('Cannot post to Instagram without at least one image or video.');}
    const accessToken = page.access_token;
    const instaAccountId = page.instagram_business_account?.id;
    if (!instaAccountId) throw new Error('No Instagram Account Connected To This Page.');
    const posts = [];
    async function waitForMediaReady(mediaId) {
      const MAX_RETRIES = 40;
      const DELAY = 8000; // 8 seconds
      for (let i = 0; i < MAX_RETRIES; i++) {
        const { data } = await axios.get(`${process.env.FB_BASE_URL}/${mediaId}?fields=status_code&access_token=${accessToken}`);
        if (data.status_code === 'FINISHED') return;
        if (data.status_code === 'ERROR') throw new Error('Instagram media processing failed.');
        await new Promise(r => setTimeout(r, DELAY));
      }
      throw new Error('Media processing timed out.');
    }
    await handlePostToInsta(images, instaAccountId, caption, accessToken, waitForMediaReady, posts, videos);
    logger.info(`Post created successfully : ${JSON?.stringify(posts)}`);
    return posts;
  } catch (err) {
    const errorMsg = err.response?.data?.error?.message || err.message;
    logger.error(`Error in processCreatePost:  ${errorMsg}`);
    throw new Error(errorMsg);
  }
}

async function handlePostToThreads(images, caption, accessToken, waitForMediaReady, posts, videos, context) {
  if (images.length > 0) {
    logger.info(`Creating Threads Image Post with ${images?.length} item(s).`);
    let containerId;
    if (images.length === 1) {
      const { data } = await threadsClient.post(`/me/threads`, null, {
        params: {
          media_type: 'IMAGE',
          image_url: images[0]?.file_url,
          text: caption,
          access_token: accessToken
        },
        context: context
      });
      containerId = data.id;
    } else {
      const childrenIds = [];
      for (let img of images) {
        const { data } = await threadsClient.post(`/me/threads`, null, {
          params: {
            media_type: 'IMAGE',
            image_url: img?.file_url,
            is_carousel_item: true,
            access_token: accessToken
          },
          context: context
        });
        childrenIds.push(data.id);
      }
      const { data: carouselData } = await threadsClient.post(`/me/threads`, null, {
        params: {
          media_type: 'CAROUSEL',
          text: caption,
          children: childrenIds.join(','),
          access_token: accessToken
        },
        context: context
      });
      containerId = carouselData.id;
    }
    await waitForMediaReady(containerId);
    const publishResp = await threadsClient.post(`/me/threads_publish`, null, {
      params: {
        creation_id: containerId,
        access_token: accessToken
      },
      context: context
    });
    posts.push({ type: 'image_post', data: publishResp.data });
  }

  if (videos.length > 0) {
    logger.info(`Creating Threads Video Post with ${videos.length} item(s).`);
    let videoContainerId;
    if (videos.length === 1) {
      const { data } = await threadsClient.post(`/me/threads`, null, {
        params: {
          media_type: 'VIDEO',
          video_url: videos[0].file_url,
          text: caption,
          access_token: accessToken
        },
        context: context
      });
      videoContainerId = data.id;
    } else {
      const videoChildrenIds = [];
      for (let vid of videos) {
        const { data } = await threadsClient.post(`/me/threads`, null, {
          params: {
            media_type: 'VIDEO',
            video_url: vid.file_url,
            is_carousel_item: true,
            access_token: accessToken
          },
          context: context
        });
        videoChildrenIds.push(data.id);
      }
      const { data: carouselData } = await threadsClient.post(`/me/threads`, null, {
        params: {
          media_type: 'CAROUSEL',
          text: caption,
          children: videoChildrenIds.join(','),
          access_token: accessToken
        },
        context: context
      });
      videoContainerId = carouselData.id;
    }
    await waitForMediaReady(videoContainerId);
    const publishResp = await threadsClient.post(`/me/threads_publish`, null, {
      params: {
        creation_id: videoContainerId,
        access_token: accessToken
      },
      context: context
    });
    posts.push({ type: 'video_post', data: publishResp.data });
  }
}

async function handlePostToInsta(images, instaAccountId, caption, accessToken, waitForMediaReady, posts, videos) {
  if (images.length > 0) {
    logger.info(`Creating Image Post with ${images?.length} item(s).`);
    let containerId;
    if (images.length === 1) {
      const { data } = await axios.post(`${process.env.FB_BASE_URL}/${instaAccountId}/media`,  null, { params: { image_url: images[0]?.file_url, caption, access_token: accessToken } });
      containerId = data.id;
    } else {
      const childrenIds = [];
      for (let img of images) {
        const { data } = await axios.post(`${process.env.FB_BASE_URL}/${instaAccountId}/media`,  null, { params: { image_url: img?.file_url, is_carousel_item: true, access_token: accessToken } });
        childrenIds.push(data.id);
      }
      const { data: carouselData = {} } = await axios.post(`${process.env.FB_BASE_URL}/${instaAccountId}/media`, null, { params: { caption, children: childrenIds, media_type: 'CAROUSEL', access_token: accessToken } });
      containerId = carouselData.id;
    }
    await waitForMediaReady(containerId);
    const publishResp = await axios.post(`${process.env.FB_BASE_URL}/${instaAccountId}/media_publish`, null, { params: { creation_id: containerId, access_token: accessToken } });
    posts.push({ type: 'image_post', data: publishResp.data });
  }

  if (videos.length > 0) {
    logger.info(`Creating Video Post with ${videos.length} item(s).`);
    let videoContainerId;
    if (videos.length === 1) {
      const { data } = await axios.post(`${process.env.FB_BASE_URL}/${instaAccountId}/media`, null, { params: { video_url: videos[0].file_url, media_type: 'REELS',caption,access_token: accessToken } });
      videoContainerId = data.id;
    } else {
      const videoChildrenIds = [];
      for (let vid of videos) {
        const { data } = await axios.post(`${process.env.FB_BASE_URL}/${instaAccountId}/media`, null,{ params: { video_url: vid.file_url, media_type: 'VIDEO', is_carousel_item: true, access_token: accessToken }});
        videoChildrenIds.push(data.id);
      }
      const { data: carouselData = {} } = await axios.post(`${process.env.FB_BASE_URL}/${instaAccountId}/media`, null, { params: { caption, children: videoChildrenIds, media_type: 'CAROUSEL', access_token: accessToken } });
      videoContainerId = carouselData.id;
    }
    await waitForMediaReady(videoContainerId);
    const publishResp = await axios.post(`${process.env.FB_BASE_URL}/${instaAccountId}/media_publish`, null, { params: { creation_id: videoContainerId, access_token: accessToken } });
    posts.push({ type: 'video_post', data: publishResp.data });
  }
}

const fetchUserDetails = async (data, context) => {
  logger.info('Entering fetchUserDetails() with Data : ', data, ' context : ', context);
  try{
    let accessToken = await fetchAccessToken({context});
    let connectionFilter = new ConnectionFilter();
    connectionFilter.appInstanceIdArray = context?.app_instance_id;
    let connection  = await getSavedConnection(connectionFilter);

    let isThreads = false;
    if (connection && connection.length > 0 && connection[0].type === 'threads') {
      isThreads = true;
    }

    if (isThreads) {
      let url = `https://graph.threads.net/v1.0/me`;
      let userDetails;
      try {
        userDetails = await threadsClient.get(url, {
          params: {
            fields: 'id,username,name,threads_profile_picture_url',
            access_token: accessToken
          },
          context: context
        });
      } catch (err) {
        logger.warn('Failed with rich fields, retrying with simple fields:', err.message);
        userDetails = await threadsClient.get(url, {
          params: {
            fields: 'id,username',
            access_token: accessToken
          },
          context: context
        });
      }
      return {
        id: userDetails.data.id,
        name: userDetails.data.name || userDetails.data.username,
        picture: { data: { url: userDetails.data.threads_profile_picture_url || '' } },
        share_page_id: ''
      };
    }

    let url = `${process.env.FB_BASE_URL}/me`;
    let userDetails = await axios.get(url,{
      params:{
        fields: 'id,name,gender,picture',
        access_token:accessToken
      }
    })
    return { ...userDetails.data, share_page_id: connection[0]?.share_page_id||'' }
  } catch (err) {
    logger.error('Error Occured at fetchUserDetails(). Error is', err);
    if(err?.status==401){
      let err =  new Error('UnAuthorized')
      err['response_status'] = 401;
      err['reason'] = 'UnAuthorized'
    }
    return {};
  }
}

const patchSharePageId = async(data, context) => {
  logger.info("Entering patchSharePageId() with data ", data, "context ", context);
  try{
    let connectionFilter = new ConnectionFilter();
    connectionFilter.appInstanceIdArray = context.app_instance_id;
    await updateConnection(connectionFilter, { share_page_id: data.pageId });
    return {"message":"success"};
  } catch(err){
    logger.error("Error Occured at patchSharePageId(). Error is  ", err);
    throw err;
  }
}


module.exports = {
  processSubscription,
  processUnsubscription,
  processWebhookSample,
  processWebhook,
  handleExchangeCode,
  fetchPages,
  fetchUserDetails,
  patchSharePageId,
  processCreatePost
}