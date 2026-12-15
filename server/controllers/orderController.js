import crypto from 'crypto';
import Order from '../models/orderSchema.js';
import Cart from '../models/cartSchema.js';
import User from '../models/userSchema.js';
import Counter from '../models/counterSchema.js';
import Menu from '../models/menuSchema.js';
import Category from '../models/categorySchema.js';
import Settings from '../models/settingsSchema.js';
import Table from '../models/tableSchema.js';
import { getIO, emitStockUpdate, emitCategoryStockUpdate, emitTablesUpdated } from '../socket.js';

import { menuCache } from './menuController.js';
import { categoryCache } from './categoryController.js';


// ─── Shared Helpers ──────────────────────────────────────────────────────────

/** Returns the current date/time adjusted to IST (UTC+5:30). */
const getISTDate = () => {
  const now = new Date();
  return new Date(now.getTime() + (now.getTimezoneOffset() * 60000) + (330 * 60000));
};

/**
 * Returns true if a category's ordering window is currently closed.
 * Returns false when the category has no time restriction.
 */
const isCategoryTimeClosed = (category) => {
  if (!category?.startTime || !category?.endTime) return false;
  const istDate = getISTDate();
  const currentMinutes = istDate.getHours() * 60 + istDate.getMinutes();
  const [startHour, startMin] = category.startTime.split(':').map(Number);
  const [endHour, endMin] = category.endTime.split(':').map(Number);
  const startMinutes = startHour * 60 + startMin;
  const endMinutes = endHour * 60 + endMin;
  return startMinutes <= endMinutes
    ? !(currentMinutes >= startMinutes && currentMinutes <= endMinutes)
    : !(currentMinutes >= startMinutes || currentMinutes <= endMinutes);
};

/**
 * Batch-fetches primary and secondary menu documents for a list of order items.
 * Returns { primaryMap, secondaryMap } both keyed by string _id.
 * Eliminates N+1 queries in processedItems builds.
 */
const batchFetchMenuMaps = async (items) => {
  const primaryIds = items.map(i => i.menuItem).filter(Boolean);
  const primaryDocs = await Menu.find({ _id: { $in: primaryIds } }).lean();
  const primaryMap = Object.fromEntries(primaryDocs.map(m => [m._id.toString(), m]));

  const secondaryIds = new Set();
  for (const item of items) {
    const menuDoc = primaryMap[item.menuItem?.toString()];
    if (!menuDoc) continue;
    const variant = menuDoc.variants?.find(v => v.size === item.size);
    if (menuDoc.isCombo && menuDoc.comboItems) {
      menuDoc.comboItems.forEach(ci => { if (ci.menuItem) secondaryIds.add(ci.menuItem.toString()); });
    }
    if (variant?.includedItems) {
      variant.includedItems.forEach(ii => { if (ii.menuItem) secondaryIds.add(ii.menuItem.toString()); });
    }
  }

  const secondaryMap = {};
  if (secondaryIds.size > 0) {
    const secondaryDocs = await Menu.find({ _id: { $in: [...secondaryIds] } }).lean();
    secondaryDocs.forEach(m => { secondaryMap[m._id.toString()] = m; });
  }

  return { primaryMap, secondaryMap };
};

/**
 * Maps a single raw order item to a fully-resolved processed item using
 * pre-fetched primaryMap / secondaryMap from batchFetchMenuMaps.
 * Spreads the original item first so counter-order extra fields are preserved.
 */
const mapItemToProcessed = (item, primaryMap, secondaryMap) => {
  const menuDoc = primaryMap[item.menuItem?.toString()];
  const variant = menuDoc?.variants?.find(v => v.size === item.size);

  const comboItems = (menuDoc?.isCombo && menuDoc.comboItems)
    ? menuDoc.comboItems.map(ci => {
        const subDoc = secondaryMap[ci.menuItem?.toString()];
        return { name: subDoc?.name || 'Combo Item', quantity: ci.quantity, price: ci.price };
      })
    : [];

  const includedItems = variant?.includedItems
    ? variant.includedItems.map(ii => {
        const incDoc = secondaryMap[ii.menuItem?.toString()];
        return { name: incDoc?.name || 'Add-on Item', quantity: ii.quantity };
      })
    : [];

  const actualPrice = variant
    ? variant.price
    : (menuDoc?.hasOffer && menuDoc?.offerPrice != null ? menuDoc.offerPrice : menuDoc?.price || 0);
  const quantity = item.quantity || 1;

  return {
    ...item,
    menuItem: item.menuItem,
    name: menuDoc?.name || item.name || 'Unknown Item',
    image: menuDoc?.image || item.image || '',
    size: item.size,
    quantity,
    price: actualPrice,
    unitPrice: actualPrice,
    costPrice: variant?.costPrice || 0,
    totalPrice: actualPrice * quantity,
    kitchenStatus: 'placed',
    bogoItem: item.bogoItem || null,
    comboItems,
    includedItems,
  };
};

// ─────────────────────────────────────────────────────────────────────────────

const calculateDistance = (lat1, lon1, lat2, lon2) => {
  const R = 6371; 
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
};

const expandUrl = async (urlString) => {
  if (!urlString || !urlString.startsWith('http')) return urlString;

  try {
    const url = new URL(urlString);
    const validHostnames = ['maps.app.goo.gl', 'goo.gl', 'maps.google.com', 'share.google'];
    if (!validHostnames.includes(url.hostname)) {
      return urlString;
    }
  } catch (e) {
    return urlString;
  }

  try {
    const response = await fetch(urlString, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      }
    });
    return response.url;
  } catch (error) {
    console.error('Expand URL Error:', error);
    return urlString;
  }
};

const extractCoordinates = (url) => {
  if (!url) return null;
  
  const coordRegex = /([-.\d]+),([-.\d]+)/g;
  let match;
  while ((match = coordRegex.exec(url)) !== null) {
    const lat = parseFloat(match[1]);
    const lng = parseFloat(match[2]);
    if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && Math.abs(lat) > 0.01) {
      return { lat, lng };
    }
  }
  return null;
};

const calculateRoadDistance = async (lat1, lon1, lat2, lon2) => {
  try {
    // Request alternative routes so we can pick the shortest one
    const response = await fetch(`https://router.project-osrm.org/route/v1/driving/${lon1},${lat1};${lon2},${lat2}?overview=false&alternatives=true`);
    const data = await response.json();
    if (data.routes && data.routes.length > 0) {
      // Pick the shortest route among all alternatives
      const shortestDistance = Math.min(...data.routes.map(r => r.distance));
      return shortestDistance / 1000;
    }
    return calculateDistance(lat1, lon1, lat2, lon2);
  } catch (error) {
    console.error('OSRM Distance Error:', error);
    return calculateDistance(lat1, lon1, lat2, lon2);
  }
};

const getNextOrderNumber = async () => {
  const counter = await Counter.findOneAndUpdate(
    { id: 'orderNumber' },
    { $inc: { seq: 1 } },
    { returnDocument: 'after', upsert: true }
  );
  return `ORD-${counter.seq.toString().padStart(4, '0')}`;
};

const checkStockAvailability = async (items) => {
  // --- OPTIMIZED: Batch-fetch all menu IDs in a single query (eliminates N+1) ---
  const primaryIds = items.map(i => i.menuItem).filter(Boolean);

  // Fetch all primary menu docs at once, populated with category and comboItems
  const primaryDocs = await Menu.find({ _id: { $in: primaryIds } })
    .populate('category')
    .populate({ path: 'comboItems.menuItem', populate: { path: 'category' } })
    .lean();
  const primaryMap = Object.fromEntries(primaryDocs.map(m => [m._id.toString(), m]));

  // Collect all secondary IDs needed (included items, bogo items)
  const secondaryIds = [];
  for (const item of items) {
    const menuDoc = primaryMap[item.menuItem?.toString()];
    if (!menuDoc) continue;
    const variant = menuDoc.variants?.find(v => v.size === item.size);
    if (variant?.includedItems) secondaryIds.push(...variant.includedItems.map(ii => ii.menuItem).filter(Boolean));
    if (variant?.isBOGO && variant?.bogoItem) secondaryIds.push(variant.bogoItem);
  }

  // Fetch secondary docs in one query if needed
  const secondaryMap = {};
  if (secondaryIds.length > 0) {
    const secondaryDocs = await Menu.find({ _id: { $in: secondaryIds } })
      .populate('category')
      .lean();
    secondaryDocs.forEach(m => { secondaryMap[m._id.toString()] = m; });
  }

  const categoryNeedsMap = {}; // categoryId -> totalAmountNeeded

  for (const item of items) {
    const menuDoc = primaryMap[item.menuItem?.toString()];
    if (!menuDoc) continue;

    if (isCategoryTimeClosed(menuDoc.category)) {
      return { available: false, itemName: `${menuDoc.name} (Not orderable at this time)` };
    }

    const variant = menuDoc.variants?.find(v => v.size === item.size);
    const multiplier = variant && variant.stockValue ? variant.stockValue : 1;
    const amountNeeded = item.quantity * multiplier;

    if (menuDoc.isCombo && menuDoc.comboItems && menuDoc.comboItems.length > 0) {
      for (const ci of menuDoc.comboItems) {
        const ciDoc = ci.menuItem; // already populated
        if (!ciDoc) continue;
        const ciAmountNeeded = item.quantity * (ci.quantity || 1);
        if (ciDoc.category && ciDoc.category.stockactive) {
          const catId = ciDoc.category._id.toString();
          categoryNeedsMap[catId] = (categoryNeedsMap[catId] || 0) + ciAmountNeeded;
        } else if (ciDoc.totalStock < ciAmountNeeded) {
          return { available: false, itemName: ciDoc.name };
        }
      }
      continue;
    }

    if (menuDoc.category && menuDoc.category.stockactive) {
      const catId = menuDoc.category._id.toString();
      categoryNeedsMap[catId] = (categoryNeedsMap[catId] || 0) + amountNeeded;
    } else if (menuDoc.totalStock < amountNeeded) {
      return { available: false, itemName: menuDoc.name };
    }

    if (variant && variant.includedItems && variant.includedItems.length > 0) {
      for (const included of variant.includedItems) {
        const includedDoc = secondaryMap[included.menuItem?.toString()];
        if (!includedDoc) continue;
        const totalNeeded = item.quantity * included.quantity;
        if (includedDoc.totalStock < totalNeeded) {
          return { available: false, itemName: `${includedDoc.name} (ingredient)` };
        }
      }
    }

    if (variant && variant.isBOGO && variant.bogoItem) {
      const bogoDoc = secondaryMap[variant.bogoItem?.toString()];
      if (bogoDoc) {
        const bogoVariant = bogoDoc.variants?.find(v => v.size === variant.bogoVariant);
        const bogoMultiplier = bogoVariant && bogoVariant.stockValue ? bogoVariant.stockValue : 1;
        const bogoAmountNeeded = item.quantity * bogoMultiplier;

        if (bogoDoc.category && bogoDoc.category.stockactive) {
          const bogoCatId = bogoDoc.category._id.toString();
          categoryNeedsMap[bogoCatId] = (categoryNeedsMap[bogoCatId] || 0) + bogoAmountNeeded;
        } else if (bogoDoc.totalStock < bogoAmountNeeded) {
          return { available: false, itemName: `${bogoDoc.name} (Free Item)` };
        }
      }
    }
  }

  // Batch-fetch only the categories we actually need to check
  const catIds = Object.keys(categoryNeedsMap);
  if (catIds.length > 0) {
    const cats = await Category.find({ _id: { $in: catIds } }).lean();
    for (const cat of cats) {
      const totalNeeded = categoryNeedsMap[cat._id.toString()];
      if (cat.totalStock < totalNeeded) {
        return { available: false, itemName: `items from ${cat.name} category` };
      }
    }
  }

  return { available: true };
};

const handleStock = async (items, type = 'reduce') => {
  const factor = type === 'reduce' ? -1 : 1;

  // --- OPTIMIZED: Batch-fetch all needed menu docs in a single query (eliminates N+1) ---
  const primaryIds = items.map(i => i.menuItem).filter(Boolean);
  const primaryDocs = await Menu.find({ _id: { $in: primaryIds } })
    .populate('category')
    .populate({ path: 'comboItems.menuItem', populate: { path: 'category' } })
    .lean();
  const primaryMap = Object.fromEntries(primaryDocs.map(m => [m._id.toString(), m]));

  // Collect secondary IDs (included items, bogo items) for a single second query
  const secondaryIds = [];
  for (const item of items) {
    const menuDoc = primaryMap[item.menuItem?.toString()];
    if (!menuDoc) continue;
    const variant = menuDoc.variants?.find(v => v.size === item.size);
    if (variant?.includedItems) secondaryIds.push(...variant.includedItems.map(ii => ii.menuItem).filter(Boolean));
    if (variant?.isBOGO && variant?.bogoItem) secondaryIds.push(variant.bogoItem);
  }
  const secondaryMap = {};
  if (secondaryIds.length > 0) {
    const secondaryDocs = await Menu.find({ _id: { $in: secondaryIds } }).populate('category').lean();
    secondaryDocs.forEach(m => { secondaryMap[m._id.toString()] = m; });
  }

  // Build all DB update operations and run them in parallel with Promise.all
  const updateOps = [];

  for (const item of items) {
    try {
      const menuDoc = primaryMap[item.menuItem?.toString()];
      if (!menuDoc) continue;

      const variant = menuDoc.variants?.find(v => v.size === item.size);
      const multiplier = variant && variant.stockValue ? variant.stockValue : 1;
      const amount = item.quantity * multiplier;

      // --- COMBO: reduce each component item's stock in parallel ---
      if (menuDoc.isCombo && menuDoc.comboItems && menuDoc.comboItems.length > 0) {
        for (const ci of menuDoc.comboItems) {
          const ciDoc = ci.menuItem; // already populated
          if (!ciDoc) continue;
          const ciAmount = item.quantity * (ci.quantity || 1);

          if (ciDoc.category && ciDoc.category.stockactive) {
            updateOps.push(
              Category.findByIdAndUpdate(ciDoc.category._id, { $inc: { totalStock: factor * ciAmount } }, { returnDocument: 'after' })
                .then(updatedCat => {
                  if (!updatedCat) return;
                  if (updatedCat.totalStock < 0) {
                    updatedCat.totalStock = 0;
                    return Category.findByIdAndUpdate(ciDoc.category._id, { totalStock: 0 })
                      .then(() => emitCategoryStockUpdate(updatedCat._id, 0));
                  }
                  emitCategoryStockUpdate(updatedCat._id, updatedCat.totalStock);
                })
            );
          } else {
            updateOps.push(
              Menu.findByIdAndUpdate(ciDoc._id, { $inc: { totalStock: factor * ciAmount } }, { returnDocument: 'after' })
                .then(updatedMenu => {
                  if (!updatedMenu) return;
                  if (updatedMenu.totalStock < 0) {
                    updatedMenu.totalStock = 0;
                    Menu.findByIdAndUpdate(ciDoc._id, { totalStock: 0 }).catch(() => {});
                  }
                  emitStockUpdate(updatedMenu._id, updatedMenu.totalStock);
                  if (type === 'reduce') {
                    if (updatedMenu.totalStock <= 0) getIO().emit('stockAlert', { type: 'outOfStock', itemId: updatedMenu._id, name: updatedMenu.name, message: `CRITICAL: ${updatedMenu.name} is now OUT OF STOCK!` });
                    else if (updatedMenu.totalStock <= 5) getIO().emit('stockAlert', { type: 'lowStock', itemId: updatedMenu._id, name: updatedMenu.name, message: `ALERT: ${updatedMenu.name} is running low (${updatedMenu.totalStock} left)` });
                  }
                })
            );
          }
        }
        continue; // skip per-item stock for combo containers
      }

      // --- CATEGORY STOCK ---
      if (menuDoc.category && menuDoc.category.stockactive) {
        updateOps.push(
          Category.findByIdAndUpdate(menuDoc.category._id, { $inc: { totalStock: factor * amount } }, { returnDocument: 'after' })
            .then(updatedCategory => {
              if (!updatedCategory) return;
              if (updatedCategory.totalStock < 0) {
                updatedCategory.totalStock = 0;
                Category.findByIdAndUpdate(menuDoc.category._id, { totalStock: 0 }).catch(() => {});
              }
              emitCategoryStockUpdate(updatedCategory._id, updatedCategory.totalStock);
              if (type === 'reduce') {
                if (updatedCategory.totalStock <= 0) getIO().emit('stockAlert', { type: 'outOfStock', itemId: updatedCategory._id, name: updatedCategory.name, message: `CRITICAL: ${updatedCategory.name} Category is now OUT OF STOCK!` });
                else if (updatedCategory.totalStock <= 5) getIO().emit('stockAlert', { type: 'lowStock', itemId: updatedCategory._id, name: updatedCategory.name, message: `ALERT: ${updatedCategory.name} Category is running low (${updatedCategory.totalStock} left)` });
              }
            })
        );
      } else {
        // --- INDIVIDUAL MENU STOCK ---
        updateOps.push(
          Menu.findByIdAndUpdate(item.menuItem, { $inc: { totalStock: factor * amount } }, { returnDocument: 'after' })
            .then(updatedMenu => {
              if (!updatedMenu) return;
              if (updatedMenu.totalStock < 0) {
                updatedMenu.totalStock = 0;
                Menu.findByIdAndUpdate(item.menuItem, { totalStock: 0 }).catch(() => {});
              }
              emitStockUpdate(updatedMenu._id, updatedMenu.totalStock);
              if (type === 'reduce') {
                if (updatedMenu.totalStock <= 0) getIO().emit('stockAlert', { type: 'outOfStock', itemId: updatedMenu._id, name: updatedMenu.name, message: `CRITICAL: ${updatedMenu.name} is now OUT OF STOCK!` });
                else if (updatedMenu.totalStock <= 5) getIO().emit('stockAlert', { type: 'lowStock', itemId: updatedMenu._id, name: updatedMenu.name, message: `ALERT: ${updatedMenu.name} is running low (${updatedMenu.totalStock} left)` });
              }
            })
        );
      }

      // --- INCLUDED ITEMS (variant add-ons) ---
      if (variant && variant.includedItems && variant.includedItems.length > 0) {
        for (const included of variant.includedItems) {
          const includedReduction = item.quantity * included.quantity;
          updateOps.push(
            Menu.findByIdAndUpdate(included.menuItem, { $inc: { totalStock: factor * includedReduction } }, { returnDocument: 'after' })
              .then(updatedIncluded => {
                if (!updatedIncluded) return;
                if (updatedIncluded.totalStock < 0) {
                  updatedIncluded.totalStock = 0;
                  Menu.findByIdAndUpdate(included.menuItem, { totalStock: 0 }).catch(() => {});
                }
                emitStockUpdate(updatedIncluded._id, updatedIncluded.totalStock);
                if (type === 'reduce') {
                  if (updatedIncluded.totalStock <= 0) getIO().emit('stockAlert', { type: 'outOfStock', itemId: updatedIncluded._id, name: updatedIncluded.name, message: `CRITICAL: ${updatedIncluded.name} (ingredient) is now OUT OF STOCK!` });
                  else if (updatedIncluded.totalStock <= 5) getIO().emit('stockAlert', { type: 'lowStock', itemId: updatedIncluded._id, name: updatedIncluded.name, message: `ALERT: ${updatedIncluded.name} (ingredient) is running low (${updatedIncluded.totalStock} left)` });
                }
              })
          );
        }
      }

      // --- BOGO ITEM ---
      if (variant && variant.isBOGO && variant.bogoItem) {
        const bogoDoc = secondaryMap[variant.bogoItem?.toString()];
        if (bogoDoc) {
          const bogoVariant = bogoDoc.variants?.find(v => v.size === variant.bogoVariant);
          const bogoMultiplier = bogoVariant && bogoVariant.stockValue ? bogoVariant.stockValue : 1;
          const bogoReduction = item.quantity * bogoMultiplier;

          if (bogoDoc.category && bogoDoc.category.stockactive) {
            updateOps.push(
              Category.findByIdAndUpdate(bogoDoc.category._id, { $inc: { totalStock: factor * bogoReduction } }, { returnDocument: 'after' })
                .then(updatedBogoCat => {
                  if (!updatedBogoCat) return;
                  if (updatedBogoCat.totalStock < 0) {
                    updatedBogoCat.totalStock = 0;
                    Category.findByIdAndUpdate(bogoDoc.category._id, { totalStock: 0 }).catch(() => {});
                  }
                  emitCategoryStockUpdate(updatedBogoCat._id, updatedBogoCat.totalStock);
                })
            );
          } else {
            updateOps.push(
              Menu.findByIdAndUpdate(variant.bogoItem, { $inc: { totalStock: factor * bogoReduction } }, { returnDocument: 'after' })
                .then(updatedBogoMenu => {
                  if (!updatedBogoMenu) return;
                  if (updatedBogoMenu.totalStock < 0) {
                    updatedBogoMenu.totalStock = 0;
                    Menu.findByIdAndUpdate(variant.bogoItem, { totalStock: 0 }).catch(() => {});
                  }
                  emitStockUpdate(updatedBogoMenu._id, updatedBogoMenu.totalStock);
                })
            );
          }
        }
      }
    } catch (error) {
      console.error(`Error handling stock for item ${item.menuItem}:`, error);
    }
  }

  // Run ALL DB updates in parallel — this is the key performance gain
  await Promise.all(updateOps);

  // Flush caches so next API calls return fresh data
  try { menuCache.flushAll(); } catch(e) {}
  try { categoryCache.flushAll(); } catch(e) {}
};
const restoreStock = async (items) => {
  await handleStock(items, 'restore');
};



const checkStoreStatusHelper = (settings) => {
  if (!settings?.operationalSettings) return { isOpen: true };
  const { isStoreOpen, isHolidayMode, businessHours } = settings.operationalSettings;

  if (isHolidayMode) return { isOpen: false, reason: 'holiday' };
  if (isStoreOpen === false) return { isOpen: false, reason: 'manual_close' };

  
  const istDate = getISTDate();

  const day = istDate.toLocaleDateString('en-US', { weekday: 'long' });

  
  const closedDays = businessHours?.closedDays || [];
  const isClosedToday = closedDays.some(d => d.toLowerCase() === day.toLowerCase());
  if (isClosedToday) {
    return { isOpen: false, reason: 'closed_day' };
  }

  if (businessHours?.open && businessHours?.close) {
    
    const parseTime = (timeStr) => {
      if (!timeStr) return 0;
      const parts = timeStr.replace('.', ':').split(':');
      const h = parseInt(parts[0], 10) || 0;
      const m = parseInt(parts[1], 10) || 0;
      return h * 60 + m;
    };

    
    const format12Hour = (timeStr) => {
      if (!timeStr) return '';
      const parts = timeStr.replace('.', ':').split(':');
      let h = parseInt(parts[0], 10) || 0;
      const m = parseInt(parts[1], 10) || 0;
      const ampm = h >= 12 ? 'PM' : 'AM';
      h = h % 12;
      h = h ? h : 12; 
      const mStr = m < 10 ? `0${m}` : m;
      return `${h}:${mStr} ${ampm}`;
    };

    const currentTime = istDate.getHours() * 60 + istDate.getMinutes();
    const openMinutes = parseTime(businessHours.open);
    const closeMinutes = parseTime(businessHours.close);

    let isStoreCurrentlyOpen = true;
    let reason = '';

    if (closeMinutes < openMinutes) {
      // CROSSES MIDNIGHT (e.g. 11:00 AM to 12:57 AM the next morning)
      if (currentTime >= openMinutes || currentTime <= closeMinutes) {
        isStoreCurrentlyOpen = true;
      } else {
        isStoreCurrentlyOpen = false;
        reason = `We open at ${format12Hour(businessHours.open)}`;
      }
    } else {
      // DOES NOT CROSS MIDNIGHT (e.g. 09:00 AM to 10:00 PM)
      if (currentTime >= openMinutes && currentTime <= closeMinutes) {
        isStoreCurrentlyOpen = true;
      } else {
        isStoreCurrentlyOpen = false;
        if (currentTime < openMinutes) {
          reason = `We open at ${format12Hour(businessHours.open)}`;
        } else {
          reason = `We closed at ${format12Hour(businessHours.close)}`;
        }
      }
    }

    if (!isStoreCurrentlyOpen) {
      return { isOpen: false, reason };
    }
  }

  return { isOpen: true };
};

class OrderController {
  // --- USER FACING METHODS ---

  async validateCart(req, res) {
    try {
      const { items } = req.body;
      const errors = [];

      if (!items || items.length === 0) {
        return res.json({ valid: false, errors: ['Your cart is empty.'] });
      }

      // OPTIMIZED: Batch-fetch all primary menu docs in one query (eliminates N+1)
      const menuItemIds = items.map(item =>
        item.menuItemId || (item.menuItem && item.menuItem._id) || item.menuItem || item._id
      ).filter(Boolean);

      const menuDocsBatch = await Menu.find({ _id: { $in: menuItemIds } }).populate('category').lean();
      const menuMap = Object.fromEntries(menuDocsBatch.map(m => [m._id.toString(), m]));

      // Collect all includedItem IDs across all variants in one pass
      const includedIds = [];
      for (const item of items) {
        const mId = item.menuItemId || (item.menuItem && item.menuItem._id) || item.menuItem || item._id;
        const menuDoc = menuMap[mId?.toString()];
        if (!menuDoc) continue;
        const variant = menuDoc.variants?.find(v => v.size === item.size);
        if (variant?.includedItems) {
          includedIds.push(...variant.includedItems.map(ii => ii.menuItem).filter(Boolean));
        }
      }

      // Fetch all includedItem docs in one query
      const includedDocsBatch = includedIds.length > 0
        ? await Menu.find({ _id: { $in: includedIds } }).lean()
        : [];
      const includedMap = Object.fromEntries(includedDocsBatch.map(m => [m._id.toString(), m]));

      for (const item of items) {
        const menuItemId = item.menuItemId || (item.menuItem && item.menuItem._id) || item.menuItem || item._id;
        const menuDoc = menuMap[menuItemId?.toString()];

        if (!menuDoc) {
          errors.push(`"${item.name || 'An item'}" is no longer available.`);
          continue;
        }

        if (menuDoc.isActive === false) {
          errors.push(`"${menuDoc.name}" is currently unavailable/inactive.`);
          continue;
        }

        if (menuDoc.category && menuDoc.category.isActive === false) {
          errors.push(`"${menuDoc.category.name}" category is currently unavailable.`);
          continue;
        }

        if (isCategoryTimeClosed(menuDoc.category)) {
          errors.push(`"${menuDoc.name}" is not available to order at this time.`);
          continue;
        }

        const variant = menuDoc.variants?.find(v => v.size === item.size);
        const multiplier = variant && variant.stockValue ? variant.stockValue : 1;
        const amountNeeded = item.quantity * multiplier;

        if (menuDoc.category && menuDoc.category.stockactive) {
          if (menuDoc.category.totalStock < amountNeeded) {
            errors.push(`"${menuDoc.name}" is out of stock.`);
          }
        } else if (menuDoc.totalStock < amountNeeded) {
          errors.push(`"${menuDoc.name}" is out of stock.`);
        }

        if (variant && variant.includedItems && variant.includedItems.length > 0) {
          for (const included of variant.includedItems) {
            const includedDoc = includedMap[included.menuItem?.toString()];
            if (!includedDoc) continue;
            const totalNeeded = item.quantity * included.quantity;
            if (includedDoc.totalStock < totalNeeded) {
              errors.push(`An ingredient for "${menuDoc.name}" is out of stock.`);
            }
          }
        }
      }

      if (errors.length > 0) {
        return res.json({ valid: false, errors: [...new Set(errors)] });
      }

      return res.json({ valid: true });
    } catch (error) {
      console.error('Cart Validation Error:', error);
      res.status(500).json({ success: false, message: 'Failed to validate cart. Please try again.' });
    }
  }

  async placeOrder(req, res) {
    try {
      const { items, address, paymentMethod, totalAmount, subtotal, discount, tax, razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body;

      
      const isUser = req.user.role === 'user';
      const finalOrderSource = isUser ? 'user' : (req.user.role || 'admin');
      const finalOrderType = isUser ? 'delivery' : (req.body.orderType || 'dine-in');

      const settings = await Settings.getSettings();

      
      if (finalOrderSource === 'user') {
        const storeStatus = checkStoreStatusHelper(settings);
        if (!storeStatus.isOpen) {
          let msg = 'Store is currently closed.';
          if (storeStatus.reason === 'holiday') {
            msg = 'We are closed for holidays. Please order again when we reopen.';
          } else if (storeStatus.reason === 'closed_day') {
            msg = 'We are closed today. Please order again tomorrow.';
          } else if (storeStatus.reason === 'manual_close') {
            msg = 'The store is currently closed. Please check back later.';
          } else if (storeStatus.reason) {
            msg = `The store is currently closed (${storeStatus.reason}).`;
          }
          return res.status(400).json({ success: false, message: msg });
        }
      }

      // Guard: delivery orders must have a valid address
      if (isUser && finalOrderType === 'delivery') {
        if (!address || !address.address || String(address.address).trim() === '') {
          return res.status(400).json({ success: false, message: 'A delivery address is required to place an order. Please add an address and try again.' });
        }
      }

      
      if (totalAmount < 140) {
        return res.status(400).json({ success: false, message: 'Minimum order amount is ₹140 to proceed to payment.' });
      }

      
      const stockCheck = await checkStockAvailability(items);
      if (!stockCheck.available) {
        return res.status(400).json({ success: false, message: `Insufficient stock for: ${stockCheck.itemName}` });
      }

      
      if (paymentMethod === 'online') {
        if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
          return res.status(400).json({ success: false, message: 'Payment verification details are missing.' });
        }

        const body = razorpayOrderId + "|" + razorpayPaymentId;
        const expectedSignature = crypto
          .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
          .update(body.toString())
          .digest("hex");

        const isAuthentic = crypto.timingSafeEqual(
          Buffer.from(expectedSignature, 'hex'),
          Buffer.from(razorpaySignature, 'hex')
        );
        if (!isAuthentic) {
          return res.status(400).json({ success: false, message: 'Invalid payment signature.' });
        }
      }

      

      const orderNumber = await getNextOrderNumber();

      
      let deliveryFee = 0;
      if (finalOrderType === 'delivery' && address.location) {
        const { freeDistanceLimit, chargePerExtraKm } = settings.deliverySettings || { freeDistanceLimit: 5, chargePerExtraKm: 10 };
        const restLat = settings.restaurantDetails?.location?.lat || parseFloat(process.env.RESTAURANT_LAT || '10.668194');
        const restLng = settings.restaurantDetails?.location?.lng || parseFloat(process.env.RESTAURANT_LNG || '76.025111');

        
        let targetUrl = address.location;
        if (targetUrl && targetUrl.startsWith('http')) {
          targetUrl = await expandUrl(targetUrl);
        }

        const coords = extractCoordinates(targetUrl);
        if (coords) {
          const { lat: userLat, lng: userLng } = coords;
          const distance = await calculateRoadDistance(restLat, restLng, userLat, userLng);
          if (distance > freeDistanceLimit) {
            deliveryFee = Math.ceil((distance - freeDistanceLimit) * chargePerExtraKm);
          }
        }
      }

      // Batch-fetch in 2 queries max, then map synchronously — zero additional DB calls
      const { primaryMap, secondaryMap } = await batchFetchMenuMaps(items);
      const processedItems = items.map(item => mapItemToProcessed(item, primaryMap, secondaryMap));

      const calculatedSubtotal = processedItems.reduce((sum, item) => sum + item.totalPrice, 0);
      const actualDeliveryFee = deliveryFee || req.body.deliveryFee || 0;
      const actualPlatformFee = req.body.platformFee || 0;
      const actualTax = tax || 0;
      const actualDiscount = discount || 0;
      const actualTotalAmount = calculatedSubtotal + actualDeliveryFee + actualPlatformFee + actualTax - actualDiscount;

      if (paymentMethod === 'online' && Math.abs(req.body.totalAmount - actualTotalAmount) > 1) {
        return res.status(400).json({ success: false, message: 'Price mismatch detected. Order rejected due to tampered total amount.' });
      }

      const user = await User.findById(req.user._id);
      if (user && !user.phone) {
        const orderPhone = address.mobile || address.phone;
        if (orderPhone) {
          user.phone = orderPhone;
          await user.save();
        }
      }

      const newOrder = new Order({
        customer: req.user._id,
        orderNumber,
        orderType: finalOrderType,
        orderSource: finalOrderSource,
        items: processedItems,
        customerDetails: {
          name: address.recipientName || address.name || req.user.name,
          phone: address.mobile || address.phone || req.user.phone,
          address: address.address,
          location: address.location || '',
          remarks: req.body.remarks || ''
        },
        address: {
          recipientName: address.recipientName || address.name || req.user.name,
          mobile: address.mobile || address.phone || req.user.phone,
          address: address.address,
          location: address.location || ''
        },
        paymentMethod: paymentMethod || 'cod',
        subtotal: calculatedSubtotal,
        deliveryFee: actualDeliveryFee,
        platformFee: actualPlatformFee,
        discount: actualDiscount,
        appliedOffers: req.body.appliedOffers || [],
        tax: actualTax,
        totalAmount: actualTotalAmount,
        paidAmount: paymentMethod === 'online' ? actualTotalAmount : 0,
        orderStatus: 'placed',
        kitchenStatus: 'placed',
        paymentStatus: paymentMethod === 'online' ? 'paid' : 'unpaid',
        razorpayOrderId,
        razorpayPaymentId,
        remarks: req.body.remarks || ''
      });

      if (finalOrderType === 'dine-in') {
        newOrder.table = req.body.tableId;
        newOrder.sessionId = req.body.sessionId || `SES-${Date.now()}`;
      }

      await newOrder.save();


      
      await handleStock(items, 'reduce');

      

      
      await Cart.findOneAndDelete({ customer: req.user._id }).catch(() => { });
      await Cart.findOneAndDelete({ user: req.user._id }).catch(() => { });

      res.status(201).json({
        success: true,
        message: 'Order placed successfully',
        data: newOrder
      });

      
      if (newOrder.paymentMethod === 'cod') {
        getIO().to('staff_room').emit('newOrder', {
          order: newOrder,
          message: `🔔 New ${newOrder.orderType.toUpperCase()} Order Received! (#${newOrder.orderNumber})`
        });
      }
      getIO().to('staff_room').emit('ordersUpdated');
      getIO().emit('orderUpdated', newOrder);
    } catch (error) {
      console.error('Order Error Details:', error);
      res.status(500).json({
        success: false,
        message: error.message || 'Error placing order'
      });
    }
  }

  async getMyOrders(req, res) {
    try {
      const limit = parseInt(req.query.limit) || 20;
      const skip = (parseInt(req.query.page || 1) - 1) * limit;

      const orders = await Order.find({ customer: req.user._id })
        .populate('items.menuItem')
        .populate('assignedDeliveryBoy', 'name phoneNumber color')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean();

      res.status(200).json({
        success: true,
        data: orders
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: 'Error fetching orders',
        error: error.message
      });
    }
  }

  async cancelOrder(req, res) {
    try {
      const order = await Order.findOne({ _id: req.params.id, customer: req.user._id });

      if (!order) {
        return res.status(404).json({ success: false, message: 'Order not found' });
      }

      if (order.orderStatus !== 'placed') {
        return res.status(400).json({
          success: false,
          message: 'This order has already been accepted and can no longer be cancelled.'
        });
      }

      if (order.kitchenStatus !== 'placed') {
        return res.status(400).json({
          success: false,
          message: `The kitchen has already started preparing your meal. It can no longer be cancelled.`
        });
      }

      
      await restoreStock(order.items);

      
      if (order.paymentStatus === 'paid') {
        order.paymentStatus = 'refunded';
      }

      order.orderStatus = 'cancelled';
      await order.save();


      getIO().to('staff_room').emit('ordersUpdated');
      getIO().emit('orderUpdated', order);

      res.status(200).json({
        success: true,
        message: order.paymentStatus === 'refunded'
          ? 'Order cancelled and amount refunded'
          : 'Order cancelled successfully'
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: 'Error cancelling order',
        error: error.message
      });
    }
  }

  

  async createCounterOrder(req, res) {
    try {
      const { customerDetails, items, orderType, paymentMethod, subtotal, tax, deliveryFee, discount, totalAmount, cashReceived, balance } = req.body;

      const stockCheck = await checkStockAvailability(items);
      if (!stockCheck.available) {
        return res.status(400).json({ success: false, message: `Insufficient stock for: ${stockCheck.itemName}` });
      }

      const orderNumber = await getNextOrderNumber();

      // Batch-fetch in 2 queries max, then map synchronously — zero additional DB calls
      const { primaryMap: coPrimaryMap, secondaryMap: coSecondaryMap } = await batchFetchMenuMaps(items);
      const processedItems = items.map(item => mapItemToProcessed(item, coPrimaryMap, coSecondaryMap));

      const calculatedSubtotal = processedItems.reduce((sum, item) => sum + item.totalPrice, 0);
      const actualDeliveryFee = deliveryFee || 0;
      const actualTax = tax || 0;
      
      const actualDiscount = discount || req.body.discount || 0;
      const actualTotalAmount = calculatedSubtotal + actualDeliveryFee + actualTax - actualDiscount;

      if ((paymentMethod === 'online' || paymentMethod === 'upi/card') && Math.abs(req.body.totalAmount - actualTotalAmount) > 1) {
        return res.status(400).json({ success: false, message: 'Price mismatch detected. Order rejected due to tampered total amount.' });
      }

      let paymentStatus = 'unpaid';
      if (paymentMethod === 'online') {
        paymentStatus = 'paid';
      } else if ((paymentMethod === 'cash' || paymentMethod === 'upi/card') && (cashReceived >= actualTotalAmount && actualTotalAmount > 0)) {
        paymentStatus = 'paid';
      } else if (cashReceived > 0 && cashReceived < actualTotalAmount) {
        paymentStatus = 'partially_paid';
      } else if (req.body.paymentStatus === 'paid' && (cashReceived >= actualTotalAmount || paymentMethod === 'online')) {
        paymentStatus = 'paid';
      }

      const initialPaidAmount = paymentStatus === 'paid' ? actualTotalAmount : (cashReceived > 0 ? Math.min(cashReceived, actualTotalAmount) : 0);
      const initialHistory = initialPaidAmount > 0 ? [{
        method: paymentMethod || 'cash',
        amount: initialPaidAmount,
        date: new Date()
      }] : [];

      const newOrder = new Order({
        orderNumber,
        orderType: orderType || 'takeaway',
        orderSource: req.body.orderSource || 'admin',
        orderStatus: orderType === 'dine-in' ? 'placed' : 'processing',
        occupiedSeats: req.body.occupiedSeats || 0,
        customerDetails: {
          name: customerDetails?.name || 'Walk-in',
          phone: customerDetails?.phone,
          address: customerDetails?.address,
          location: customerDetails?.location,
        },
        items: processedItems,
        subtotal: calculatedSubtotal,
        tax: actualTax,
        deliveryFee: actualDeliveryFee,
        discount: actualDiscount,
        appliedOffers: req.body.appliedOffers || [],
        totalAmount: actualTotalAmount,
        paidAmount: initialPaidAmount,
        paymentHistory: initialHistory,
        paymentMethod,
        cashReceived: cashReceived || 0,
        balance: Math.max(0, actualTotalAmount - initialPaidAmount),
        paymentStatus
      });

      if (orderType === 'dine-in' && req.body.tableId) {
        newOrder.table = req.body.tableId;
      }

      await newOrder.save();

      await handleStock(items, 'reduce');

      res.status(201).json({ success: true, data: newOrder });

      getIO().to('staff_room').emit('newOrder', {
        order: newOrder,
        message: `🔔 New ${newOrder.orderType.toUpperCase()} Order Received! (#${newOrder.orderNumber})`
      });
      getIO().to('staff_room').emit('ordersUpdated');
      getIO().emit('orderUpdated', newOrder);
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }

  async getOrders(req, res) {
    try {
      const { type, startDate, endDate, history, temporary } = req.query;
      const page = parseInt(req.query.page || 1);
      const limit = req.query.limit ? parseInt(req.query.limit) : (history === 'true' ? 50 : 50);
      const skip = (page - 1) * limit;

      let finalQuery;

      if (history === 'true') {
        // --- HISTORY MODE: show completed/cancelled/delivered orders ---
        // Do NOT use baseFilter here — it incorrectly excludes refunded online orders,
        // cancelled user-delivery orders, etc.
        let histQuery = {};
        if (temporary === 'true') {
          histQuery = { orderStatus: 'delivered', paymentStatus: 'unpaid' };
        } else {
          histQuery = {
            $or: [
              { orderStatus: 'cancelled' },
              { orderStatus: { $in: ['completed', 'delivered'] }, paymentStatus: 'paid' }
            ]
          };
        }

        if (startDate && endDate) {
          const end = new Date(endDate);
          end.setHours(23, 59, 59, 999);
          histQuery.createdAt = { $gte: new Date(startDate), $lte: end };
        } else if (startDate) {
          histQuery.createdAt = { $gte: new Date(startDate) };
        } else if (endDate) {
          const end = new Date(endDate);
          end.setHours(23, 59, 59, 999);
          histQuery.createdAt = { $lte: end };
        }
        // No default date restriction — return ALL history orders when no date range is set

        // Order type filter (with aliases)
        if (type && type !== 'all') {
          if (type === 'takeaway') {
            histQuery.orderType = { $in: ['takeaway', 'take-away', 'counter'] };
          } else if (type === 'dine-in') {
            histQuery.orderType = { $in: ['dine-in', 'dining'] };
          } else if (type === 'delivery') {
            histQuery.orderType = { $in: ['delivery', 'online'] };
          } else {
            histQuery.orderType = type;
          }
        }

        // Status filter
        const statusFilter = req.query.status;
        if (statusFilter && statusFilter !== 'all') {
          histQuery.orderStatus = statusFilter;
        }

        // Payment status filter
        const paymentStatusFilter = req.query.paymentStatus;
        if (paymentStatusFilter && paymentStatusFilter !== 'all') {
          histQuery.paymentStatus = paymentStatusFilter;
        }

        // Payment method filter
        const paymentMethodFilter = req.query.paymentMethod;
        if (paymentMethodFilter && paymentMethodFilter !== 'all') {
          histQuery.paymentMethod = paymentMethodFilter;
        }

        // Delivery boy filter
        const deliveryBoy = req.query.deliveryBoy;
        if (deliveryBoy && deliveryBoy !== 'all') {
          if (deliveryBoy === 'unassigned') {
            histQuery.$or = [
              { assignedDeliveryBoy: { $exists: false } },
              { assignedDeliveryBoy: null }
            ];
          } else {
            histQuery.assignedDeliveryBoy = deliveryBoy;
          }
        }

        // Search filter
        const search = req.query.search;
        if (search && search.trim()) {
          const s = search.trim();
          const escapedS = s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const rawDigits = s.replace(/\D/g, '');
          let cleanPhoneDigits = rawDigits;
          if (cleanPhoneDigits.length === 12 && cleanPhoneDigits.startsWith('91')) {
            cleanPhoneDigits = cleanPhoneDigits.slice(2);
          } else if (cleanPhoneDigits.length === 11 && cleanPhoneDigits.startsWith('0')) {
            cleanPhoneDigits = cleanPhoneDigits.slice(1);
          } else if (cleanPhoneDigits.length > 10 && cleanPhoneDigits.startsWith('91')) {
            cleanPhoneDigits = cleanPhoneDigits.slice(2);
          }

          const orConditions = [
            { orderNumber: { $regex: escapedS, $options: 'i' } },
            { 'customerDetails.name': { $regex: escapedS, $options: 'i' } },
            { 'customerDetails.phone': { $regex: escapedS, $options: 'i' } },
            { 'address.recipientName': { $regex: escapedS, $options: 'i' } },
            { 'address.mobile': { $regex: escapedS, $options: 'i' } },
          ];

          if (cleanPhoneDigits.length >= 4 && cleanPhoneDigits !== s) {
            orConditions.push(
              { 'customerDetails.phone': { $regex: cleanPhoneDigits, $options: 'i' } },
              { 'address.mobile': { $regex: cleanPhoneDigits, $options: 'i' } }
            );
          }

          histQuery = {
            $and: [
              histQuery,
              { $or: orConditions }
            ]
          };
        }

        finalQuery = histQuery;
      } else {
        const activeQuery = {
          $or: [
            { orderStatus: { $nin: ['cancelled', 'completed', 'delivered'] } },
            { orderStatus: { $in: ['completed', 'delivered'] }, paymentStatus: { $ne: 'paid' } }
          ]
        };

        if (req.query.dateFilter !== 'all') {
          const todayStart = new Date();
          if (todayStart.getHours() < 5) todayStart.setDate(todayStart.getDate() - 1);
          todayStart.setHours(5, 0, 0, 0);
          activeQuery.createdAt = { $gte: todayStart };
        }

        if (type) activeQuery.orderType = type;
        finalQuery = activeQuery;
      }

      const [orders, totalCount] = await Promise.all([
        Order.find(finalQuery)
          .populate('items.menuItem', 'name image')
          .populate('table', 'tableNumber mergedGroup')
          .populate('assignedDeliveryBoy', 'name phoneNumber color')
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        history === 'true' ? Order.countDocuments(finalQuery) : Promise.resolve(null)
      ]);

      res.json({ success: true, data: orders, totalCount, page, limit });
    } catch (error) {
      console.error('getOrders error:', error);
      res.status(500).json({ success: false, message: error.message });
    }
  }

  async updateOrderStatus(req, res) {
    try {
      const { id } = req.params;
      const ALLOWED_STATUS_UPDATES = ['orderStatus', 'kitchenStatus', 'paymentStatus', 'paymentMethod', 'assignedDeliveryBoy', 'cashReceived', 'totalAmount', 'paidAmount', 'rejectionReason', 'remarks', 'adminNotes', 'customerDetails', 'balance', 'outstandingBill'];
      const updateData = {};
      for (const key of ALLOWED_STATUS_UPDATES) {
        if (req.body[key] !== undefined) updateData[key] = req.body[key];
      }

      const originalOrder = await Order.findById(id);
      if (!originalOrder) return res.status(404).json({ success: false, message: 'Order not found' });


      if (updateData.orderStatus === 'cancelled' && originalOrder.orderStatus !== 'cancelled') {
        await restoreStock(originalOrder.items);
      }

      // Removed automatic paymentStatus = 'paid' when orderStatus === 'delivered'

      // Partial payment / Payment history logic
      if (req.body.paymentAmount !== undefined) {
        const amount = Number(req.body.paymentAmount);
        const method = req.body.paymentMethod || originalOrder.paymentMethod || 'cash';
        const recordedBy = req.user?._id;

        const total = updateData.totalAmount ?? originalOrder.totalAmount ?? 0;
        const currentPaid = (Array.isArray(originalOrder.paymentHistory) && originalOrder.paymentHistory.length > 0)
          ? originalOrder.paymentHistory.reduce((sum, p) => sum + (Number(p.amount) || 0), 0)
          : (originalOrder.paidAmount || 0);

        const remainingBalance = Math.max(0, total - currentPaid);

        if (amount > 0) {
          if (!originalOrder.paymentHistory) originalOrder.paymentHistory = [];

          // Deduplicate rapid double clicks (< 5s for identical method & amount)
          const isRecentDup = originalOrder.paymentHistory.some(p => 
            p.method === method &&
            p.amount === amount &&
            p.date && (Date.now() - new Date(p.date).getTime() < 5000)
          );

          if (!isRecentDup && remainingBalance > 0) {
            const actualAmount = Math.min(amount, remainingBalance);
            originalOrder.paymentHistory.push({ method, amount: actualAmount, recordedBy });
            originalOrder.paidAmount = currentPaid + actualAmount;
            updateData.paymentMethod = originalOrder.paymentHistory.length > 1 && originalOrder.paymentHistory.some(p => p.method !== method) ? 'split' : method;
          }
        }

        const newPaid = (Array.isArray(originalOrder.paymentHistory) && originalOrder.paymentHistory.length > 0)
          ? originalOrder.paymentHistory.reduce((sum, p) => sum + (Number(p.amount) || 0), 0)
          : (originalOrder.paidAmount || 0);

        if (newPaid >= total && total > 0) {
          updateData.paymentStatus = 'paid';
          updateData.balance = 0;
        } else if (newPaid > 0) {
          updateData.paymentStatus = 'partially_paid';
          updateData.balance = total - newPaid;
        } else {
          updateData.paymentStatus = 'unpaid';
          updateData.balance = total;
        }
      } else if (updateData.cashReceived !== undefined || updateData.totalAmount !== undefined) {
        // Fallback for older frontend code
        const cash = updateData.cashReceived ?? originalOrder.cashReceived;
        const total = updateData.totalAmount ?? originalOrder.totalAmount;
        if (originalOrder.paymentMethod === 'cash' && cash >= total && total > 0) {
          updateData.paymentStatus = 'paid';
          updateData.paidAmount = total;
        }
      }

      if (originalOrder.orderType === 'delivery' && originalOrder.orderSource === 'user' && updateData.items) {
        return res.status(403).json({ success: false, message: 'User delivery orders cannot have their items modified by admin' });
      }

      Object.assign(originalOrder, updateData);

      if (!["cash", "upi/card", "online", "cod", "wallet", "Not Specified", "split"].includes(originalOrder.paymentMethod)) {
        originalOrder.paymentMethod = 'Not Specified';
      }
      if (!["paid", "unpaid", "refunded", "partially_paid"].includes(originalOrder.paymentStatus)) {
        if (updateData.paymentStatus) originalOrder.paymentStatus = updateData.paymentStatus;
        else originalOrder.paymentStatus = 'unpaid';
      }

      const order = await originalOrder.save();


      await order.populate([
        { path: 'items.menuItem', select: 'name image' },
        { path: 'table', select: 'tableNumber mergedGroup' }
      ]);

      
      if (order.orderType === 'dine-in' && (order.orderStatus === 'completed' || order.orderStatus === 'delivered' || order.paymentStatus === 'paid')) {
        if (order.table) {
          const activeOrdersRemaining = await Order.countDocuments({
            table: order.table._id,
            orderStatus: { $nin: ['completed', 'delivered', 'cancelled'] },
            _id: { $ne: order._id } 
          });

          if (activeOrdersRemaining === 0) {
            const currentTable = await Table.findById(order.table._id);
            if (currentTable && currentTable.mergedGroup && currentTable.mergedGroup.length > 0) {
              await Table.updateMany(
                { tableNumber: { $in: currentTable.mergedGroup } },
                { $set: { mergedGroup: [] } }
              );
              if (typeof emitTablesUpdated === 'function') emitTablesUpdated();
            }
          }
        }
      }

      
      if (order.assignedDeliveryBoy) {
        await order.populate('assignedDeliveryBoy', 'name phoneNumber color');
      }

      getIO().to('staff_room').emit('ordersUpdated');
      getIO().emit('orderUpdated', order);
      res.json({ success: true, data: order });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }

  async deleteOrder(req, res) {
    try {
      const { id } = req.params;
      const order = await Order.findById(id);
      if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

      if (order.orderStatus !== 'cancelled') {
        await restoreStock(order.items);
      }

      await Order.findByIdAndDelete(id);
      getIO().to('staff_room').emit('ordersUpdated');
      res.json({ success: true, message: 'Order deleted and stock restored' });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }

  async updateItemStatus(req, res) {
    try {
      const { orderId, itemId } = req.params;
      const { kitchenStatus } = req.body;

      const allowedStatuses = ['placed', 'preparing', 'ready', 'delayed'];
      if (!allowedStatuses.includes(kitchenStatus)) {
        return res.status(400).json({ success: false, message: `Invalid kitchen status: "${kitchenStatus}"` });
      }

      const order = await Order.findById(orderId);
      if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

      const item = order.items.id(itemId);
      if (!item) return res.status(404).json({ success: false, message: 'Item not found' });

      item.kitchenStatus = kitchenStatus;
      await order.save();

      await order.populate('items.menuItem', 'name image');

      getIO().to('staff_room').emit('ordersUpdated');
      getIO().emit('orderUpdated', order);
      res.json({ success: true, data: order });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }

  async updateAllItemsStatus(req, res) {
    try {
      const { orderId } = req.params;
      const { kitchenStatus } = req.body;

      const allowedStatuses = ['placed', 'preparing', 'ready', 'delayed'];
      if (!allowedStatuses.includes(kitchenStatus)) {
        return res.status(400).json({ success: false, message: `Invalid kitchen status: "${kitchenStatus}"` });
      }

      const order = await Order.findById(orderId);
      if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

      
      let isChanged = false;
      order.items.forEach(item => {
        if (item.kitchenStatus !== kitchenStatus) {
          item.kitchenStatus = kitchenStatus;
          isChanged = true;
        }
      });

      if (isChanged) {
        order.markModified('items');
        await order.save();

      }

      await order.populate('items.menuItem', 'name image');

      getIO().to('staff_room').emit('ordersUpdated');
      getIO().emit('orderUpdated', order);
      res.json({ success: true, data: order });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }

  async addItems(req, res) {
    try {
      const { id } = req.params;
      const { items } = req.body;

      const stockCheck = await checkStockAvailability(items);
      if (!stockCheck.available) {
        return res.status(400).json({ success: false, message: `Insufficient stock for: ${stockCheck.itemName}` });
      }

      const order = await Order.findById(id);
      if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

      if (['cancelled', 'delivered'].includes(order.orderStatus)) {
        return res.status(403).json({ success: false, message: 'Finalized orders cannot be modified' });
      }

      if (order.orderType === 'delivery' && order.orderSource === 'user') {
        return res.status(403).json({ success: false, message: 'User delivery orders cannot have their items modified by admin' });
      }

      const enrichedItems = await Promise.all(items.map(async item => {
        const menuDoc = await Menu.findById(item.menuItem);
        const variant = menuDoc?.variants?.find(v => v.size === item.size);
        return {
          ...item,
          name: menuDoc?.name || item.name,
          image: menuDoc?.image || item.image,
          costPrice: variant?.costPrice || 0,
          kitchenStatus: 'placed'
        };
      }));
      order.items.push(...enrichedItems);
      await order.save();

      await handleStock(items, 'reduce');

      await order.populate('items.menuItem', 'name image');
      getIO().to('staff_room').emit('ordersUpdated');
      getIO().emit('orderUpdated', order);
      res.json({ success: true, data: order });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }

  async removeItem(req, res) {
    try {
      const { orderId, itemId } = req.params;

      const order = await Order.findById(orderId);
      if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

      if (['cancelled', 'delivered'].includes(order.orderStatus)) {
        return res.status(403).json({ success: false, message: 'Finalized orders cannot be modified' });
      }

      if (order.orderType === 'delivery' && order.orderSource === 'user') {
        return res.status(403).json({ success: false, message: 'User delivery orders cannot have their items modified by admin' });
      }

      const item = order.items.id(itemId);
      if (item) {
        await handleStock([item], 'restore');
        order.items.pull(itemId);
        await order.save();

        await order.populate('items.menuItem', 'name image');
      }

      getIO().to('staff_room').emit('ordersUpdated');
      getIO().emit('orderUpdated', order);
      res.json({ success: true, data: order });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }

  async updateItemQuantity(req, res) {
    try {
      const { orderId, itemId } = req.params;
      const { quantity } = req.body;

      if (quantity < 1) return res.status(400).json({ success: false, message: 'Quantity must be at least 1' });

      const order = await Order.findById(orderId);
      if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

      if (['cancelled', 'delivered'].includes(order.orderStatus)) {
        return res.status(403).json({ success: false, message: 'Finalized orders cannot be modified' });
      }

      const item = order.items.id(itemId);
      if (!item) return res.status(404).json({ success: false, message: 'Item not found' });

      const diff = quantity - item.quantity;
      if (diff > 0) {
        const stockCheck = await checkStockAvailability([{ menuItem: item.menuItem, quantity: diff, size: item.size }]);
        if (!stockCheck.available) {
          return res.status(400).json({ success: false, message: `Insufficient stock for: ${stockCheck.itemName}` });
        }
        await handleStock([{ menuItem: item.menuItem, quantity: diff, size: item.size }], 'reduce');
      } else if (diff < 0) {
        await handleStock([{ menuItem: item.menuItem, quantity: Math.abs(diff), size: item.size }], 'restore');
      }

      item.quantity = quantity;
      item.totalPrice = (item.unitPrice || item.price || 0) * quantity;

      await order.save();

      await order.populate('items.menuItem', 'name image');

      getIO().to('staff_room').emit('ordersUpdated');
      getIO().emit('orderUpdated', order);
      res.json({ success: true, data: order });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }

  async updateOrderItems(req, res) {
    try {
      const { id } = req.params;
      const { items } = req.body;

      const order = await Order.findById(id);
      if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

      if (['cancelled', 'delivered'].includes(order.orderStatus)) {
        return res.status(403).json({ success: false, message: 'Finalized orders cannot be modified' });
      }

      await restoreStock(order.items);

      const stockCheck = await checkStockAvailability(items);
      if (!stockCheck.available) {
        await handleStock(order.items, 'reduce');
        return res.status(400).json({ success: false, message: `Insufficient stock for: ${stockCheck.itemName}` });
      }
      order.items = await Promise.all(items.map(async item => {
        const menuDoc = await Menu.findById(item.menuItem);
        const variant = menuDoc?.variants?.find(v => v.size === item.size);
        const unitPrice = item.unitPrice || item.price || variant?.price || 0;
        const quantity = item.quantity || 1;
        return {
          ...item,
          name: menuDoc?.name || item.name,
          image: menuDoc?.image || item.image,
          unitPrice,
          price: unitPrice,
          costPrice: variant?.costPrice || 0,
          totalPrice: item.totalPrice || (unitPrice * quantity),
          kitchenStatus: item.kitchenStatus || 'placed'
        };
      }));

      if (req.body.customerDetails) {
        order.customerDetails = req.body.customerDetails;
      }

      if (req.body.paymentMethod !== undefined) {
        order.paymentMethod = req.body.paymentMethod;
      }
      if (req.body.paymentStatus !== undefined) {
        order.paymentStatus = req.body.paymentStatus;
      }
      if (req.body.cashReceived !== undefined) {
        order.cashReceived = req.body.cashReceived;
      }
      if (req.body.balance !== undefined) {
        order.balance = req.body.balance;
      }
      if (req.body.outstandingBill !== undefined) {
        order.outstandingBill = req.body.outstandingBill;
      }

      const subtotal = order.items.reduce((acc, item) => acc + (item.totalPrice || ((item.unitPrice || item.price || 0) * item.quantity)), 0);
      order.subtotal = subtotal;
      order.totalAmount = Math.max(0, subtotal - (order.discount || 0) + (order.deliveryFee || 0) + (order.platformFee || 0) + (order.tax || 0) + (order.outstandingBill || 0));

      // Re-synchronize payment status and balance with new totalAmount
      const totalPaid = (Array.isArray(order.paymentHistory) && order.paymentHistory.length > 0)
        ? order.paymentHistory.reduce((sum, p) => sum + (Number(p.amount) || 0), 0)
        : (order.paidAmount || 0);
      order.paidAmount = totalPaid;

      if (order.paymentStatus !== 'refunded') {
        if (order.totalAmount <= 0 || order.paidAmount >= order.totalAmount) {
          order.paymentStatus = 'paid';
          order.balance = 0;
        } else if (order.paidAmount > 0) {
          order.paymentStatus = 'partially_paid';
          order.balance = order.totalAmount - order.paidAmount;
        } else {
          order.paymentStatus = 'unpaid';
          order.balance = order.totalAmount;
        }
      }

      if (!["cash", "upi/card", "online", "cod", "Not Specified", "split"].includes(order.paymentMethod)) {
        order.paymentMethod = 'Not Specified';
      }

      if (!["paid", "unpaid", "refunded", "partially_paid"].includes(order.paymentStatus)) {
        order.paymentStatus = 'unpaid';
      }

      await order.save();

      await handleStock(order.items, 'reduce');

      await order.populate('items.menuItem', 'name image');
      getIO().to('staff_room').emit('ordersUpdated');
      getIO().emit('orderUpdated', order);
      res.json({ success: true, data: order });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }

  async clearHistory(req, res) {
    try {
      const { orderType, startDate, endDate, ids, temporary } = req.query;
      let query = {};

      if (ids) {
        query = { _id: { $in: ids.split(',') } };
      } else {
        if (temporary === 'true') {
          query = { orderStatus: 'delivered', paymentStatus: 'unpaid' };
        } else {
          query = {
            $or: [
              { orderStatus: 'cancelled' },
              { orderStatus: { $in: ['completed', 'delivered'] }, paymentStatus: 'paid' }
            ]
          };
        }

        if (orderType && orderType !== 'all') {
          if (orderType === 'takeaway') {
            query.orderType = { $in: ['takeaway', 'take-away', 'counter'] };
          } else if (orderType === 'dine-in') {
            query.orderType = { $in: ['dine-in', 'dining'] };
          } else if (orderType === 'delivery') {
            query.orderType = { $in: ['delivery', 'online'] };
          } else {
            query.orderType = orderType;
          }
        }

        if (startDate || endDate) {
          query.createdAt = {};
          if (startDate) query.createdAt.$gte = new Date(startDate);
          if (endDate) {
            const end = new Date(endDate);
            end.setHours(23, 59, 59, 999);
            query.createdAt.$lte = end;
          }
        }
      }

      const result = await Order.deleteMany(query);
      getIO().to('staff_room').emit('ordersUpdated');
      res.json({ success: true, message: `${result.deletedCount} orders cleared`, deletedCount: result.deletedCount });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }
}

export default new OrderController();
